# Shared devbox runner

`scripts/devbox-run.mjs` runs Linux commands on registered, open CN devbox slots.
It requires Node 22, Python 3, Git, tar and the user's working SSH command locally; boxes
need Linux, Python 3.9 or later, Git, tar and Bash. It uses the public
`~/.claude/orchestrator/_shared/res` controller, with no local build/lane locks.

```sh
node scripts/devbox-run.mjs \
  --project my-project --task verify --repo /absolute/path/to/repo \
  --ref worktree --pool devbox-cn --shards 4 --timeout 90 \
  --need node --artifact 'reports/*.xml' --out /tmp/my-verification \
  -- 'npm test -- --shard={shard}/{shards}'

node scripts/devbox-run.mjs \
  --project vesdk --task android-verify --repo /absolute/path/to/tiktok_vesdk \
  --need vesdk-android --affinity vesdk-android-main \
  -- './gradlew test'

node scripts/devbox-run.mjs gc --host 192.0.2.10 --days 7

node scripts/devbox-run.mjs \
  --project my-project --task tests --repo /absolute/path/to/repo \
  --shards auto --units-file /tmp/test-files.txt --need node \
  -- 'npm test -- {units}'

node scripts/devbox-run.mjs prewarm \
  --project my-project --repo /absolute/path/to/repo --ref main \
  --need node --command 'npm ci && npm run build'
```

VE/vesdk Android work must specify **`--need vesdk-android`**. The capability
belongs only on boxes provisioned with that toolchain; a large CPU count does
not establish readiness. Other examples include `--need node,chromium`.
Multiple `--need` arguments combine their requirements. Most capabilities come
from the slot's `caps=...` registry description. **VAK `@video-agent/perception-core`
tests must pass `--need cxx`** to `devbox-run.mjs`, before the `--` command delimiter
(or alongside `--commands-file` for a compiler-dependent batch). `cxx` means the
exact `clang++` executable is on the runner's bootstrapped PATH and `clang++ --version`
succeeds. A generic `c++`, GCC, or a versioned-only compiler does not qualify.
Unproven, missing and stale compiler capabilities are ineligible, even if preferred.
A `prefer=vesdk-android` slot ranks first for eligible requests that need
`vesdk-android` and last for generic work. Generic jobs may use it when the
other eligible slots are occupied.

The text after `--` is a Bash command. Quote it as one shell argument when it
contains shell expansion, pipes or redirects. `{shard}` is one-based and
`{shards}` is the total. Each shard is a separate local holder process and takes
its own remote slot. Shards can queue when fewer slots are available.

Each box may provision a **nonsecret `~/devbox-env.sh`** with its toolchain
`PATH`, `JAVA_HOME`, `ANDROID_HOME` and similar settings. The runner sources it
inside `bash -lc` before the command. If absent, it prepends
`$HOME/.local/node/bin:$HOME/.local/bin` to PATH. Shared-cache exports and
explicit `--env` values are applied after this bootstrap. The runner never
copies this file between machines; the box owner maintains it. TikTok host
repositories remain on RemoteX / TT-VEIS, rather than these devbox worktrees.

## Project test fan-out

Any project repo can supply a JSON command list, for example:

```json
[
  {"id":"agent", "command":"node --test packages/agent/test/*.test.mjs"},
  {"id":"render", "command":"node --test packages/render/test/*.test.mjs"},
  {"id":"types", "command":"npm run typecheck"}
]
```

```sh
node scripts/devbox-run.mjs --project my-project --task focused --repo /absolute/project \
  --ref worktree --commands-file /absolute/task/commands.json --shards 3 \
  --cores 2 --memory 4 --disk-gib 2 --need node --out /absolute/task/devbox
```

Each shard acquires its own claim and isolated checkout. Listed commands run once as units;
`summary.json` joins `projectCommands` ids/hashes to shard `attempts[].unitTimings` and return receipts.
Use explicit shards to start independent claims; auto uses measured capacity and duration history.
For more unit workers within claims, add `--workers N` with per-worker cores/memory/disk;
existing fixed-port, checkout-mutating and artifact constraints retain serial unit execution.
Keep setup inside each command if required; the runner does not infer dependencies between entries.
Commands cannot contain the runner's `{units}`, `{shard}` or `{shards}` placeholders.

`shard-k-state.json` follows acquisition, preparing, launching, running, transferring and returning.
`running` requires the remote command-start marker; `admittedAt`, `commandStartedAt`,
phase transitions and `preparingSec` distinguish upload/setup from command execution.
A heartbeat updates active state every 15 seconds. Preparation over a minute is marked for diagnosis,
with final phase timings and admission-to-command seconds; it does not assert a command started.
Slow uploads still need their measured transfer budget. Cached/warm host preference spills immediately on max-claims or closed I/O admission when another eligible host is ready; other warm waits get at most 30 seconds before selecting ready capacity. A waiter for one cached host does not reserve unrelated hosts. Adapters must forward `--exclude-host` and `--exclude-reason` before the shared runner's `--` delimiter on every direct or command-list path. A task-local function override cannot affect a path that calls the runner subprocess directly.
A holder's `yield-requested=yes` is
advisory waiting demand; it does not automatically stop preparation or preempt a running devbox job.

## Options and results

| Option | Behavior |
| --- | --- |
| `--project`, `--task`, `--repo` | Task and repository root are required. An explicit project names the shared repository. |
| `--ref HEAD\|worktree\|<commit-or-ref>` | Defaults to HEAD; worktree adds the tracked diff against HEAD and nonignored untracked files |
| `--allow-lfs-pointers` | Explicitly permit intentional pointer text (for example fixture repositories). Defaults off; `summary.json` records `allowLfsPointers` and bounded pointer findings. Source-transfer gates still apply. |
| `--pool devbox-cn\|devbox-cn-light` | Heavy default weights; light inherits small weights for checks under about five minutes; host capacity is shared |
| `--profile browser-cold` | One host-exclusive `devbox-cn` lease for an isolated latency-sensitive command; see below |
| `--shards N\|auto` | 1–64 independent shard holders; auto estimates weighted host headroom and duration history for host rows |
| `--cores N`, `--mem-gib GiB` (or `--memory GiB`), `--disk-gib GiB` | Explicit per-claim reservations; omitted values inherit the category/host configuration |
| `--workers N` | Set an explicit worker limit. N=1 selects serial execution. N>1 takes explicit per-worker claim weights |
| `--serial` | Use historical serial execution within each shard |
| `--serial-units-file PATH` | List source-relative units that require serial execution. If one is selected, the invocation uses serial execution within each shard |
| `--target-seconds N` | Estimated batch turnaround target for worker placement. Defaults to the remote command timeout in seconds |
| `--worker-trees` | Give each unit a private writable source copy and use independent lease lanes |
| `--commands-file JSON` | Independent project commands as strings or `{id, command}` entries; scheduled as named units with per-command hashes and unit receipts; replaces `-- COMMAND` and `--units-file` |
| `--units-file PATH` | One source-relative test file per line; units are balanced and invoked separately |
| `--timeout MIN` | Positive minutes, at most 120, default 120; each remote command gets this full budget starting at launch |
| `--queue-timeout MIN\|auto` | Positive minutes, at most 120, or opt-in `auto`; defaults to `max(timeout, 30)`; bounds cumulative admission, source transfer and input preparation per shard across retries, excluding command execution |
| `--artifact GLOB` | Repeatable, workspace-relative files; fetched into one tar per shard attempt |
| `--fetch-timeout MIN` | Remote artifact collection/manifest budget (default 15, max 120) |
| `--artifact-timeout MIN` | Archive connection timeout cap (default 120, >0 and <=120). Each connection gets `min(cap, max(15 min, announced bytes / 0.2 MB/s))`; interrupted reads resume up to three times |
| `--out DIR` | Logs and summary; defaults to a unique directory in the local temporary directory; refuses to overwrite a previous run |
| `--env K=V` | Repeatable explicit command environment; credential-related and SSH/Git configuration variables are refused |
| `--affinity KEY` | Defaults to repository identity + branch/ref |
| `--prefer-host IP`, `--prefer-slot ID` | Preferred box or slot, subject to availability, capabilities and FIFO |
| `--priority high --for REASON` | Queued release/nightly admission, only for a [registered caller tuple](res-contract.md); does not preempt a lease |
| `--need CAP[,CAP]` | Required capabilities, including probe-derived `cxx` for `clang++` |
| `--exclude-slot ID[,ID]`, `--exclude-host IP[,IP]` | Initially skip these slots or hosts. Both options are repeatable. |
| `--exclude-reason TEXT` | State a reason and keep caller exclusions for the entire wait. Include the reason in the worker report when adding exclusions or a slot preference. |
| `--submodules` | Transfer recursively pinned commits from initialized local submodules, including unpublished commits. |
| `--rerun-on-fail` | Retry a failed shard once on another slot, preferring a different box |
| `--allow-flaky` | A failing shard that passes its rerun may make the overall run pass |
| `--watch-pid PID` | Watch an explicit worker PID; otherwise watches the launching parent |

`shard-k.log` streams command output and runner diagnostics. `summary.json`
contains the project, task, commit, command hash, overall exit and a `shards`
array. Each shard includes `slot`, `host`, `exit`, `durationSec`, `log`, `flaky`
and `attempts`; an SSH stream drop with a readable supervised exit sets
`sshDropRecovered: true` and preserves that exit. The remaining output and
artifacts are fetched before cleanup and lease return. Unreadable exit status
after bounded recovery is `reason: "ssh-drop-unconfirmed"`. Attempts also record returns, bundle bytes, artifacts and
cleanup failures. The overall exit is the first nonzero shard result in shard
order, or the cancellation status. Command failures retain their exit codes;
command timeout is 124, queue/transfer expiry is 125, SIGINT is 130 and SIGTERM is 143.

`--timeout` starts when the remote supervisor launches the command. Waiting for
admission, uploading sources and preparing inputs use `--queue-timeout`; that
budget is cumulative across disk retries and `--rerun-on-fail`. Each command
attempt gets a fresh full command budget. The default `max(timeout, 30)` keeps
preparation bounded while allowing short light checks to wait for a busy pool.
With one attempt, the execution path is bounded by queue/preparation plus
command budgets, followed by bounded cleanup, receipt recovery and readback.
The local command watchdog allows 15 seconds for the supervisor to reap and
publish its exit; the remote deadline itself is exact.

Summaries, shards and attempts expose `outcome`: `success`, `command-failed`,
`command-timeout`, `queue-transfer-timeout`, `cancelled`, `preparation-failed`,
`infra` or `runner-failed` (a later runner operation failed after a successful command).
Prewarm summaries can also report `already-cached` (exit 0) or `nothing-seeded`
(exit 75).
A failed command with a concrete missing build-tool spawn diagnostic can return
`outcome: "infra"`, `reason: "missing-toolchain"` and
`toolchain: { "code": "ENOENT", "tools": ["clang++"] }`. The original exit code
is retained. In TAP output, a missing-tool diagnostic must explain every failed
record; unrelated assertion failures remain command failures. Consumers should
use the typed receipt, not infer a product red from TAP `not ok` alone.

A command that verifies HTTP 507 from `/media/visibility-sync` with response
code `employee_disk_reserve` should write the exact line
`DEVBOX_INFRA employee_disk_reserve` to stderr and exit 75. If it captures
child output into an artifact, it must still publish this line and propagate
the exit. A bare 75 or a different HTTP 507 is not this signal. After verified
cleanup and lease return, the runner tries once on a different, currently
admissible host with the same constraints and input pins. A parent-owned
lease cannot move. The runner's live workspace guard reports the same signal
if disk drops to or below the reserve before launch. If no alternate can run
or it reports the same error, consumers get `exit: 75`, `outcome: "infra"`,
`reason: "employee_disk_reserve"` in `summary.json`. `run-all` counts this as
`INFRA RETRYABLE`, not as a test failure or a local fallback.

Timeouts also record `expiredBudget: "command"` or `"queue-transfer"` on shards
and attempts. Queue/transfer expiry prints “queue/transfer limit reached;
command did not get its budget” and is a preparation limit, with exit 125.
A preparation substep that times out before command launch is not a command
timeout. Attempts preserve `commandExit` separately from later cleanup/return errors.
Every command outcome line, including artifact failure diagnostics, derives
from the exit/signal; recovered exit 124 always prints a command timeout.
`commandTimeoutMin` and `queueTimeoutMin` appear in the summary. Phase timings
continue to report admission, source transfer, input preparation and command
execution separately; SSH launch establishment is preparation time.

Callers that used `--timeout` as a total deadline must set `--queue-timeout`
explicitly and budget both phases plus the existing cleanup/readback grace.
For example, `--timeout 5 --queue-timeout 25` allows up to 25 minutes of
preparation and a full 5-minute command. Artifact fetch, retirement and raw
`res --timeout` commands retain their existing meanings.

Res acquisition and return stdout/stderr stream line by line with UTC timestamps
into each shard log. `shard-k-state.json` is updated atomically during waits,
including waiter-start, rollback/return, acknowledgement and reported-slot
progress; it is finalized after cleanup. Summaries include `stateFile` and
`resEvents` with operation, stream and time. Live state retains the first 10
and newest 490 events (2,000 characters each); logs retain the complete stream.
The final raw res stdout is still parsed after close, so progress/redaction
does not change lease arbitration or slot ownership. This observability does
not override the controller's current stale-waiter setting, including the
`RES_WAITER_STALE_SECONDS=300` live hotfix.

Each attempt includes `phaseTimings.seconds`: `slotWaitAdmission`,
`sourceTransferIn`, `inputPreparation`, `remoteCommand`, `artifactCollection`,
`transferOut` and `cleanup`, in wall seconds. Their sum is `totalSec`; the same
breakdown is printed in one `attempt phases` line. Admission includes probes,
placement checks and slot waiting. Source transfer includes bundle export,
upload and checkout; cleanup includes confirmation, lease return and refresh.
Shared snapshot creation before the attempts is outside this breakdown.

`phaseTimings.inputs` records `verifySec`, `seedSec` and `rebuildSec` for each
input, including zeroes for cache hits. These are details within the phases,
not additional wall time: seed time includes its verification, and a seed
command's rebuild is a subset of seed time. A rebuild inside the caller's
command has `rebuildSec: null` and `rebuildInRemoteCommand: true`, since only
the caller can distinguish it from its other work. Failed seeds retain elapsed
time. `bytesIn` and `bytesOut` count SSH stdin/stdout payload bytes, including
source/seed archives, command output, receipts and artifact archives; SSH
framing/compression and stderr are excluded. Artifact collection measures
remote traversal/tar work, with blocking output writes left in transfer out.

The summary also includes `requestedShards`, `shardPlan` (count, assignment
strategy and expected total command seconds), and the run mode. Attempts record
`cpus`, `hostCores`, `heavyHolders` and `commandDurationSec`; unit runs include
their assigned `units` and per-unit duration/exit receipts.

## Placement waits

Keep task inputs usable on any matching devbox. When free matching capacity is
available only on an excluded host, the controller names those hosts in the
shard log and displays `self_restricted` in `res status`. With no reason,
a queued shard drops its soft exclusions after five minutes in this condition,
keeps its FIFO position, and records `softExclusionsDropped: {hosts, slots, afterSec}`
in `summary.json`. A subsequent failure includes the rerun guidance.
`DEVBOX_SOFT_EXCLUDE_MINUTES` changes the threshold. A reasoned wait longer
than ten minutes in this condition wakes an armed owner watcher once. Failed
slots, hosts refused by the live disk guard, quarantine, and slot requirements
still constrain placement. Auto sizing and prewarm plan from current eligible
capacity and can decline to launch when it is unavailable. Install the matching
`res` for soft fallback, waiter diagnostics and retained-hold protection.

## Rebuild costs and declared inputs (BC-135–137)

Declare input availability instead of pinning a cache with host exclusions:

```sh
node scripts/devbox-run.mjs --project vesdk --task android-verify --repo "$PWD" \
  --need vesdk-android --affinity vesdk-android-main --warm-cost 27m \
  -- './gradlew test'
```

`--input name=N,hash=SHA256|none,rebuildable=yes|no,cost=45s|27m,size=GiB[,seed=SOURCE][,path=/remote/path]`
is repeatable. `--inputs FILE.json` accepts an array (or `{ "inputs": [...] }`)
with the same fields; JSON may use a boolean for `rebuildable` and seconds for
`cost`. Names are unique within a call. Paths are optional, absolute remote
paths; without one, the input lives at `ROOT/inputs/NAME/HASH`. SHA-256 covers
file bytes; directory hashing covers sorted relative UTF-8 file names, newline,
size in bytes, newline, then each file's bytes. Empty directories do not affect
the hash. Symlinks and special files are refused. `size` is a GiB budget, not an
exact-byte assertion; positive sizes bound the verified content. `seed=` requires
`rebuildable=yes`, a SHA-256 hash (not `none`), and a positive size.

The registered runner root may be a symlink or bind mount. Default input paths
are built from the current root; a cache record from an older root is
reverified rather than followed. Symlinks below the root are still refused.
Reasoned host and slot exclusions also apply to pre-admission input probes.

A local seed path is scanned before any SSH or lease using the existing
credential transfer gate, then staged as a task-owned archive. Private paths,
symlinks and special files are refused before copying. Hash and size must match
before transfer; the receiver verifies again before publishing the input.
Binary plist seeds require a source-only export. `seed=cmd:COMMAND` runs a
source-only seed command on the selected box under the normal supervisor;
`DEVBOX_INPUT_PATH` names its output. Commands cannot fetch login-dependent
material. Such dependencies must be non-rebuildable or prepared by the task
through its normal authorized tooling. Seed commands get separate control
directories and cleanup before the main command.

The main command receives `DEVBOX_INPUTS_DIR=ROOT/inputs` and
`DEVBOX_INPUTS_FILE=CONTROL/inputs.json`, a JSON map from input names to paths.
It must build any missing rebuildable input that has no seed or whose seed
command is too expensive to run automatically. Validated local file/directory
seeds always transfer, regardless of the declared rebuild cost. The normal-run
300-second seed limit applies only to host-side seed commands, using their
observed cost when available or their declared cost otherwise. A skipped command
prints its cost, limit and mapped path before the main command, with a reminder
to use `--prewarm`. Every missing, unseeded input gets an explicit notice naming
the input and the path the main command must create. After the command and
confirmed cleanup, a stat-only check reports `input NAME was never created at
PATH` for any such path still absent, without changing the command's exit code.
These notices are also recorded in `attempts[].unseededInputs` and
`attempts[].uncreatedInputs` in `summary.json`; an unavailable existence check
is recorded as `attempts[].inputExistenceError`, not as a missing path.
`prewarm` seeds all declared sources on otherwise idle eligible hosts:

```sh
node scripts/devbox-run.mjs prewarm --project video-agent --repo "$PWD" \
  --input 'name=sg-prepare,hash=SHA256,rebuildable=yes,cost=45s,size=1,seed=./prepare-inputs'
```

An input-only prewarm command defaults to `true` and skips hosts where all
inputs are already verified. An explicit build `--command` still runs once per
idle host at nice 10. Prewarm never seeds or runs a build on a busy host.

A reproducible archive is not host-bound, even when it is already cached on
one host. Declare its seed and `rebuildable=yes` on the original sharded run:
placement can then use both warm and cold hosts, and the runner uploads only
when the selected host lacks the verified bytes. Do not probe the cache by
first declaring `rebuildable=no` and then retrying the whole run on refusal:
a mix of admitted and refused shards makes that retry unsafe.

For example, VAK's package verification builds `vak-historical-git` as a
small pack of pinned commits, trees and fixture blobs from the VAK checkout.
The verification `plan.json` records the exact `gitArchive.file`, `.hash`
(SHA-256) and `.bytes`. For an existing plan, reseed that exact pack with:

```sh
node scripts/devbox-run.mjs prewarm --project video-agent --task vak-history-reseed \
  --repo "$VAK_REPO" --ref "$VAK_COMMIT" --need vak \
  --input "name=vak-historical-git,hash=$PACK_SHA256,rebuildable=yes,cost=1s,size=$PACK_SIZE_GIB,seed=$PACK_FILE"
```

Set `PACK_SIZE_GIB` to at least `gitArchive.bytes / 1073741824`. If the
original file is gone, use a VAK checkout containing the plan's pinned Git
objects; the kit can rebuild the small pack and emit the seed manifest:

```sh
node scripts/devbox-vak-history.mjs "$VAK_REPO" "$PLAN_JSON" "$NEW_PACK" > "$INPUTS_JSON" &&
node scripts/devbox-run.mjs prewarm --project video-agent --task vak-history-reseed \
  --repo "$VAK_REPO" --ref "$VAK_COMMIT" --need vak --inputs "$INPUTS_JSON"
```

Use new task-owned paths for `NEW_PACK` and `INPUTS_JSON`. The rebuilder
uses only the plan's named source objects and refuses bytes that differ from
the original SHA-256 or size. It does not fetch or substitute today's
`origin/main`. The runner still applies the transfer gate and rechecks the
hash on the selected devbox. Busy hosts can be retried when idle or seeded
on demand by rerunning with the same rebuildable declaration.

`devbox-inputs/HOST.json` (under the normal runner cache directory) records
version 1, `inputs`, and entries keyed `NAME+HASH`, with `path`, `bytes`, and
`verifiedAt` Unix seconds. Missing or expired entries trigger read-only SSH
hash/size verification; a failed verification removes the entry. Successful
seeds and runs update the index atomically under its existing local state lock.
Hardware, running emulators/devices, stateful containers, and state that requires
login to retrieve must be declared non-rebuildable. A task can provide an
absolute verification path or have the owner register a current marker in the
index. The runner verifies the marker/content, not emulator or container health;
the task retains those health probes. Uncommitted source is transferred by
`--ref worktree` and is not host-bound input state.

The implicit warm input is keyed by project, repository identity and affinity,
and tracked separately for each slot. Legacy warm slots are backfilled read-only
from the affinity record and matching slot receipt; a newer slot use invalidates
the old affinity marker. `--warm-cost` declares its cold rebuild
penalty. Successful timing receipts record cold and warm durations; with history,
the estimate is their median difference. Explicit costs remain authoritative
until both classes have at least three observations. Seed observations likewise
replace declared input costs after three samples, using a bounded 21-sample
median. For an unseeded rebuild, one missing input can be measured against three
successful runs with all inputs present and the same warm/cold cache class; its
command-duration delta supplies the observations. Multi-input rebuilds retain
declared costs until separately observed; the runner does not invent per-input
breakdowns. Without a manifest, declared warm cost, or usable history, rebuild cost
is zero and normal placement/exclusion behavior applies.

For each compatible candidate, the runner supplies verified workspace warmth
and missing-input cost. A missing non-rebuildable input excludes the candidate.
For a busy slot, `res` uses the current holder's expected lease duration less
its elapsed time. The runner supplies the median of up to 21 successful leases
for the same command, including time spent preparing and cleaning up after
acquisition. Older timing records fall back to measured command time. If the
holder has no estimate, placement can use a historical duration for that slot
when it matches the same recorded holder start, then falls back to 300 seconds.
When an estimate has elapsed and the holder is still active, `res` uses the
original estimate for the remaining wait. It caps the holder estimate and adds
the expected durations of waiters that have already selected that slot.

When a host with a verified warm workspace can admit a lane, `res` compares
the wait for an unreserved warm slot with the rebuild cost on free slots of
that host. At most one waiter selects each warm slot. Lanes beyond the available
warm slots can start cold alongside those waiters. When the warm hosts cannot
admit another lane, placement uses free slots on other eligible hosts.
`--affinity` still selects the workspace scope, and `--warm-cost` still supplies
the cold penalty until the timing history can replace it. Explicit slot and
host preferences still rank tied costs. `res` owns FIFO and rechecks policy,
capabilities, quarantine and capacity when claiming.
The runner refreshes inputs, metrics and scores each minute while waiting.
Decision tables (`host`, `slot`, `waitSec`, `rebuildSec`, `totalSec`, `queuedAhead`, reasons)
appear in shard logs and `attempts[].placementDecisions` in `summary.json`;
the runner's input estimate is also retained in `attempts[].inputPlan`.

With a 27-minute cold VESDK build and 43-second warm build, the measured rebuild
penalty is 1,577 seconds. A single lane waits for a warm slot with 900 seconds
remaining. A second lane can rebuild in parallel on the same host. If the warm
holder has 2,100 seconds remaining, both lanes can start cold.
For VAK SG prepare, a 45-second reusable source-only prepare input missing on
an idle host beats waiting 10 minutes for a cached host; seed the input, verify
its hash, and run the prepare command using its mapped path. A box-local
stateful prepare container declared `rebuildable=no` keeps the job on the box
that has a verified marker. These examples assume matching registered CN
capabilities and the normal disk/load/memory gates; SG itself remains probes-only.

`machine.conf` adds the following integer keys (no host suffixes):

| Key | Default | Meaning |
| --- | --- | --- |
| `DEVBOX_REBUILD_PLACEMENT` | `1` | `0` disables cost-aware placement; non-rebuildable manifests then fail closed |
| `DEVBOX_INPUT_TTL_SECONDS` | `300` | Read-only input verification TTL, 1–86400 seconds |
| `DEVBOX_INPUT_WAIT_CAP_SECONDS` | `2700` | Maximum holder wait estimate, 1–86400 seconds |
| `DEVBOX_INPUT_SEED_MAX_SECONDS` | `300` | Normal-run host-side seed command cost limit (observed/declared), 1–86400 seconds; local file/directory transfers are not limited; `prewarm` overrides it |

Publish configuration via a sibling temporary file and rename. The kill switch
retains normal placement, disk reservation and slot hygiene; rebuildable inputs
still get verified/seeded for the command. Running placement refreshes retain last-good input settings during an invalid
reload. `res` likewise keeps waiter thresholds/FIFO state and warns once; valid
unknown configuration keys are ignored by the controller. Matching runner and `res` revisions
are required for explicit input placement.

BC-137 reservations end on return/reclaim and never duplicate a live slot's
exact owner. New workspaces retain configured project/host disk cost; existing
per-slot project worktrees reserve zero base disk. Missing declared content
adds its size budget, including prewarm, with a live disk check before seeding.
Direct `res take`/`wait-pool` may pass `--disk-gib N` (zero allowed),
`--disk-gib-file JSON` for per-slot overrides, or `--extra-disk-gib N` to add
content cost without reducing the configured base. The real 53 GiB floor stays.
Legacy anonymous reservations expire at the previous TTL; the owner should
archive them under quiescence as part of rollout rather than retaining churn.

`res take SLOT --maintenance --for 'worktree cleanup' ...` exempts only disk
admission and reserves zero disk; load/memory, policy, row limits and FIFO still
apply. `gc` uses this explicit flag for expired-tree and repo/image cleanup.
Workers never edit a slot worktree in place: use a separate checkout or ship an
experiment through the snapshot. Cleanup is an acquisition gate, not a release hook: outputs of the last job (including a failed artifact fetch) remain available until reuse, and the incoming parent reset itself can dirty an engine. Before resetting a generated checkout, the runner inspects both the old index and the incoming gitlinks. It saves tracked changes in `CONTROL/slot-edits/*.patch` and nonignored untracked names (NUL-separated, directories may be grouped) in `*.untracked.zlist`. After changing the parent, it restores initialized modules to their requested pins and verifies their status, even when a child HEAD already matches. This also covers a flat source directory changing back into a submodule. Ignored build caches and separately managed `.data` are not swept. New worktree overlays are applied as requested; they are not stale edits.

`slotHygiene` records the patch/manifest paths and the previous **workspace** job, run ID and holder. The workspace receipt wins over slot-wide history; legacy fields without a matching record are unknown. Unowned Git directories and unresolved edits stop preparation before the command starts. Never manually reset a source, cache, or a checkout leased by another task.

`git clean -fd` skips nested Git repositories, so preparation handles the untracked ones that an earlier job left. After the archive step it checks each repository:

- **Removed:** every commit (all refs, stashes, reflogs and a detached HEAD) is reachable from a remote-tracking ref of a network remote, and there are no edits or untracked files. Deleted tracked files and ignored files do not count as edits. A commit that was only fetched by hash has no remote-tracking ref, so it does not qualify.
- **Quarantined:** everything else, including linked checkouts, repositories that contain other repositories, and a group in which one borrows objects. The whole directory is renamed to `ROOT/nested-quarantine/<UTC time>-<id>/payload` on the same disk. `source.json` beside it records the original path, reason, size and previous job.
- **Left in place:** a symlinked path or `.git`, files of another user, another filesystem, or a full quarantine. The slot then counts as dirty.

The log has one line for each repository, and `nestedRepositories` in the attempt has the same data. Registered submodules, planned modules, ignored build caches and `.data` are not touched. In the slot root's repository this covers `.data/` at every depth, also when the new commit does not ignore it: it can be the only copy of a job's output, so it is kept and does not make the slot dirty. Only the top-level `.data` has a scoped cleanup. **A nested `.data`, like any ignored file, stays visible to later jobs of the same project on that slot,** so a job must not trust one that it did not write.

The quarantine holds at most 12 entries and 40 GiB per runner root. Entries never expire, because each can be the only copy. The hourly cold archive does not cover them: it accepts only browser evidence files. The owner reviews an entry and removes it by hand.

When a quarantine is over half of either limit, each run that prepares a slot there logs a `WARNING` line. The hourly archive sweep logs `NESTED QUARANTINE ALERT` for the primary runner root of its hosts.

Verified LFS files move to the slot's `devbox-lfs/` store before this step and move back after the dirty check, so they are never leftovers and never quarantined. If a preparation stops in between, the content stays in the store or in the checkout, and the next run uses it. A repair leaves pointer text in the checkout and keeps all stored content, also below the disk limit.

If a checkout is still dirty, the error names at most 10 leftover paths and prints the repair command. `devbox-dirty-slots.json` in the shared state marks that slot for this project and source store. Placement then skips it for them, and other projects can still use it. The repair takes the slot's own lease, resets to the last commit that was prepared there successfully (from the slot receipt, or the reflog for a receipt without `commit`), runs the same cleaning, and clears the mark only if the checkout is clean:

```sh
node scripts/devbox-run.mjs repair-slot --slot devbox-cn-1
```

For `video-agent` snapshots containing the VAK devbox verifier, the runner
checks the warm VAK install stamp against the installed vendored render-host
entry and its `compatibility.json` before launching the command. A slot may
have a clean source checkout but keep `node_modules` written by a different
job. If the install does not match the pinned lockfile or the manifest is
missing, the runner drops only `.data/devbox-verify/install.sha` in the leased
worktree. VAK's verifier then runs its normal `npm ci`; the runner does not
remove `node_modules` or modify the host-wide npm cache.

## CPU budgets and unit sharding

On enrolled CN hosts the runner refreshes admission metrics before requesting a slot
when the cached sample is over 60 seconds old. It checks again every minute while
waiting and refreshes the selected host after a run with confirmed cleanup.
The probe reads field 2 of Linux `/proc/loadavg` (the five-minute average), the
CPU count, `MemAvailable` and available GiB on the workspace-root filesystem. Samples are atomically published to
`<RES_DIR>/devbox-metrics/<host>.json` with a local Unix timestamp in seconds.
Migrated host rows require a sample under five minutes old and close admission
when metrics are unavailable. `res status` reports those migrated gates as closed;
unmigrated numbered registries retain their baseline static fallback and leave
`dynamic-only` rows closed. `probe_age_seconds` and `facts` describe the separate
hourly hardware/root probe, not admission telemetry. The shared sampler normally
runs once per minute (default admission freshness under 180 seconds); its failed
sample is not used for admission. On Linux SSH timeouts it retries at its normal
cadence (at least 45 seconds between attempts), rather than waiting five minutes.
The runner's separate local metrics cache is usable for under 300 seconds.
Existing workspace disk checks still run before the job.
With light reclaim enabled, a light-pool FIFO head can recover a hold older than
15 minutes when `res` can prove the recorded local holder PID is dead.

Each admission sample also reads `/proc/pressure/io` into `io_some_avg10`,
`io_some_avg60` and `io_full_avg10` (null if unavailable). Heavy claims close with
`reason=io-pressure` above `DEVBOX_IO_SOME_AVG60_MAX=25` or
`DEVBOX_IO_FULL_AVG10_MAX=10`, with `.<host>` overrides. On migrated host rows both categories share this
I/O check; legacy numbered registries preserve their original light behavior. The cached closure reopens below 80% of both thresholds and survives
sample refreshes in `devbox-metrics/<host>.io-state.json`. Unknown PSI permits
admission and appears as `io=unknown` in status. Set both thresholds to 100 to
disable the I/O check, including a prior closure. Waiters use their normal
metric refresh and admission retry path.

The dynamic disk budget keeps at least 53 GiB available after reservations,
released on return. Active dynamic leases keep CPU, memory and disk weights
reserved until exact ownership is returned; legacy anonymous entries retain their TTL. The runner inventories per-slot project worktrees before admission. Workspace costs apply only to that exact lease ID; unseen IDs use the declared/default cold cost. An explicit `--disk-gib` takes precedence over inventory costs; input/retained-data adjustments remain additive. See the res contract for [disk budgets and rollout](res-contract.md#changes-in-v110) and [load and memory admission](res-contract.md#changes-in-v19).

Immediately before each command launch, the runner reads host cores from the
mini's `devbox-hosts.json` and counts currently held registered heavy slots on
that box. Proven dead local holder PIDs are excluded; incomplete or remote
holder metadata is counted conservatively. Light slots do not contribute to
the denominator. The budget is
`min(host_cores, max(2, floor(host_cores / max(1, heavy_holders))))`.
Each retry recomputes it. A budget is a launch-time snapshot, not a dynamically
changing limit when another job starts or finishes.

Commands receive `DEVBOX_CPUS`, `MAKEFLAGS=-j$DEVBOX_CPUS`,
`CMAKE_BUILD_PARALLEL_LEVEL`, `NODE_TEST_WORKERS`, `VITEST_MAX_THREADS`,
`JEST_WORKERS`, and `npm_config_jobs`. The runner appends
`-Dorg.gradle.workers.max=$DEVBOX_CPUS` to `GRADLE_OPTS` after the toolchain
bootstrap and explicit environment, preserving any existing options. Generated
CPU limits take precedence over conflicting `--env` values. Jobs with their
own worker option should use the budget explicitly, for example
`ninja -j"$DEVBOX_CPUS"` or `pytest -n "$DEVBOX_CPUS"`.

`--shards auto` uses estimated weighted headroom on migrated hosts, with final
admission enforced by `res`; numbered registries retain free-slot planning.
Capabilities, exclusions and quarantines apply. It never creates more shards
than units. With history,
it targets at least 120 seconds per shard. For known unit timings it also
reduces N when an uneven assignment would leave a shard below that target.
Cold jobs use one shard. With zero free eligible slots it refuses rather than
queueing; explicit N retains normal bounded queueing. A short job still needs
one shard, and availability can change after planning.

With `--units-file`, each nonblank line is an exact workspace-relative source
file, including spaces if present. Duplicate paths, traversal, and files absent
from the selected snapshot are refused. `{units}` without a list discovers
conventional tracked JS/TS `.test`/`.spec` files and `__tests__` files,
Python `test_*.py`, Go `*_test.go`, and Java/Kotlin `*Test` files; use a list for
other layouts. Worktree mode also discovers uploaded overlay test files.
With `--submodules`, transferred pinned module files are valid units and are
included in discovery using their superproject-relative paths.

Each unit invokes the Bash command separately, replacing `{units}` with one
shell-quoted filename; without that placeholder the filename is appended.
Use `{units}` for commands containing pipelines or multiple shell statements.
Units within a shard run sequentially and remaining units run after a test
failure, retaining the first nonzero exit. `{shard}` and `{shards}` still work.
When all units have previous timings, longest-first greedy assignment puts the
next longest unit on the least-loaded shard. Otherwise assignment is
round-robin. Explicit N greater than the unit count is refused.

### Concurrent unit batches

```bash
node scripts/devbox-run.mjs --project my-project --task unit-batch --repo . \
  --units-file /tmp/test-files.txt --workers 4 --cores 1 --mem-gib 2 --disk-gib 8 \
  --target-seconds 180 --need node -- 'node --test {units}'
```

Supply an explicit unit file or use `{units}` discovery. The same snapshot
validation and quoting rules apply. The measured duration of each unit decides
launch priority. Workers take the longest remaining unit as they become free.
Unit lists default to automatic in-lease concurrency, including lists discovered
through `{units}`. The existing shard layout still applies. Within each
admitted lease, the runner picks a width that fits the reserved CPU and memory
and starts with serial execution when it lacks resource measurements for a unit.
Serial receipts record average CPU cores and peak process RSS. Automatic budgets
use the highest observed samples for the same command and unit list, with CPU
and memory headroom. RSS is a sizing estimate for subprocess trees. The user
scope enforces a generous memory ceiling and proportional CPU sharing.

Use `--workers N` with N>1 to request explicit per-worker reservations.
With the default `--shards 1`, explicit worker mode coordinates the claims for
the whole batch. Supply `--shards N` or `--shards auto` to set the explicit
limit inside each shard lease. The estimated turnaround target applies to
coordinated placement. Incomplete duration history reduces explicit placement
width to one and coordinated placement records `missing-unit-timing`.

`--cores` and `--mem-gib` reserve capacity per simultaneous unit. One packed
claim multiplies those weights by its admitted width. Core reservations govern
admission and placement; they do not impose a runtime CPU ceiling. Units can use
idle cores beyond their reservations. `--disk-gib` covers a
lease's checkout, source view and transient output. Independent claims each
reserve that disk weight. Verified input seeding charges its additional disk
requirement. For writable trees, include the possible overlapping copies in the lease's disk estimate.

Memory reservations remain the requested or measured admission weights. Runtime
memory ceilings serve as runaway guards: each lease and unit receives the larger
of its requested memory and 25% of the host's available memory at admission,
capped by the memory that admission can grant after other reservations and the
host's memory reserve. These ceilings do not reserve that extra memory. The lease
records its admission sample and grant; later memory changes do not raise the
ceiling. Older controllers without this metadata retain the requested ceiling.

Measured host rows run worker batches with bubblewrap and unprivileged
namespaces. The runner prefers the non-setuid
`shared/toolchains/bubblewrap-0.13.1/bin/bwrap` under the registered runner
root, with a PATH lookup as a fallback. When the systemd user manager delegates
cgroup v2 controllers, every child scope sets `CPUWeight` to 100 times its
reserved cores, rounded down and bounded to 1–10000. It verifies the effective
CPU weight, memory ceiling and disabled swap before executing. The unit timing
receipt includes the cgroup readback (`runtimeResources`): weight, `cpu.max`,
any quota in ancestor cgroups, and memory and swap ceilings. CPU weight
controls proportional sharing under contention. `MemoryMax` and
`MemorySwapMax=0` enforce the memory budget. Receipts record `limits: cgroup`.

When the cgroup probe fails, the runner can use `limits: soft`. Every unit uses
the host's full allowed CPU set with reduced scheduling priority (`nice -n 5`). Every
250 ms the runner samples the sum of resident memory across the unit's
process tree. Two continuous seconds above the budget terminate that unit's
PID namespace. Its receipt records `resourceFailure: memory` and peak
sampled RSS. These are best-effort limits. Short spikes can go undetected,
and summed RSS counts shared pages once per process. CPU usage receipts
include sampled process-tree CPU time.

### Disk writes

New files stay in memory until the kernel flushes them, about 30 s later and in
one piece. A single dependency install fills a devbox disk this way, and every
commit of every other job then waits in its queue. The supervisor therefore
writes the new files of its own run (workspace and `TMPDIR`) back earlier, in
8 MB chunks, at 120 MB/s per disk for all runs on the host together. It starts
when the host has 64 MB of unwritten data and leaves out files changed in the
last three seconds. Runs take turns through a lock per disk in `ROOT/write-back/`;
the kernel releases the lock of a process that died. After ten seconds without a
turn, a run leaves that chunk to the kernel. Commands never wait for any of this
and are never stopped, so a run takes as long as before.

The shard log ends with one `paced write-back` line when something was written
early. `runtimeResources.writeBack` has the limit, bytes, chunks, waiting time
for other runs, skipped bytes and scan time. `checks` counts the looks at the
host's unwritten data, `peakDirtyBytes` is the most they saw, and `scans` counts
the looks at the files. Zero `scans` therefore means that the host never had
64 MB of unwritten data at a check, not that the pacing failed. The limit covers files created or
grown during the command. It does not cover source preparation, a file rewritten
in place in a directory without recent changes, a file that keeps growing,
commands that call `fsync` themselves, data that a `sync` of any process or the
kernel writes within the first five seconds, or
what is still unwritten when the command ends. It is not a cgroup limit: the
devboxes run cgroup v1 and delegate only cpu, memory and pids to the user.

The outer lease also uses the generous memory ceiling, with a verified systemd
scope when available. The supervisor always samples summed process-tree RSS; a
sustained two-second overage ends the lease even when it has a systemd scope.
Swap remains disabled in systemd scopes.
The shard attempt receipt records the admission sample and reservation
(`resourceReservation`) and the outer `runtimeResources` readback (or `rss-fallback`
when systemd could not enforce the ceiling). The outer scope's weight uses the
full reservation, including fractional cores; job-count hints stay integral.

Node, Gradle, Make and CMake receive job-count hints in both modes.
`run-all.mjs` records each suite's peak RSS and average CPU cores (user + system
CPU time divided by suite wall time) in its result receipts and `suite-memory`
history. Devbox and landing plans sum the largest per-suite CPU reservations that
can overlap, rounding each successful historical peak up to a quarter core and
using one core for a suite without CPU history. The worker count is independent
of that CPU reservation. Memory requests remain twice the sum of the highest
measured RSS peaks for the planned concurrency. Unknown memory carries a minimal
one-byte request on devbox; host admission still checks headroom, reservations and
pressure. Devbox, Mini2 and local suite observations are kept separately.
The sealed source view contains checked-out tracked files and symlinks,
including initialized submodule contents, plus validated overlays. Missing
paths and empty gitlink directories are omitted. Verified inputs are mounted
read-only. Each unit
gets a private writable `DEVBOX_RUN_DIR`, `HOME`, `TMPDIR`, cache and network
namespace. Use `PORT=0` for an ephemeral local listener and `DEVBOX_UNIT_ID`
for names that a tool requires. The scope has no host Docker socket or host
user session. Commands requiring a host daemon, external networking, Git
metadata or normal workspace artifact collection can use the existing serial
unit mode. The runner uses serial execution for artifact collection and for
recognized fixed-port, host-tool and checkout-writing commands. A command
wrapper can hide these dependencies. Use `--serial` or list those units with
`--serial-units-file`. These switches preserve the requested shard layout.
For a list that must run sequentially end to end, also set `--shards 1`.

Before any sandboxed unit starts, probes verify bubblewrap and the selected
limit mode. Unsupported hosts run the list
serially. The attempt receipt reports the actual `unitExecution` mode, width,
limit mode or serial reason, even when the requested or planned width was higher.
If source discovery or copying fails, the runner executes the remaining units
serially and records the reason. If any sandboxed units completed, the receipt
reports `mode: mixed` with the sandboxed width and `serialWidth: 1`. The runner
lets any active units finish and preserves their results.
Sandboxed units publish per-unit receipts and clean private outputs when the
supervisor confirms teardown.

The allocator compares queue time, source and input preparation, estimated
command critical path and cleanup. It gives priority to one weighted claim,
then independent claims on one host, then the fewest compatible hosts within
the target. A writable-tree request uses the independent-claim path. When a
ready layout would use multiple hosts or miss the target, a measured holder
end can justify waiting for one host within the target. If no layout is expected to meet the
target, the allocator admits the fastest ready layout. The queue timeout still bounds admission. All
claims in the chosen group are checked and published together under the
devbox admission guard. FIFO, bypass limits, capability and input constraints,
fresh host facts, and CPU, memory, disk and I/O gates remain in force.

`batch-placement.json` and `summary.json` show the admitted layout, timing
estimate and deciding constraint. Successful units update duration history.
The existing timeout and cancellation paths stop the remote supervisor and
check teardown before return. The standard retry flags apply to an admitted
lane and keep its worker width and per-unit budgets.

After cleanup, the mini merges successful unit durations and successful-run
aggregate command durations into `_shared/timings/<repo-id>.json`, with sample
counts and UTC update times. The repository identity is shared across linked
worktrees. Command history keys include the command and unit list, so unrelated
lists do not share auto-sizing estimates. Unit durations include command
startup overhead, but exclude source transfer and cleanup. Failed/cancelled
units do not become successful duration samples. With `DEVBOX_CACHE_DIR`, all
runner cache records, including timings, live there instead. Timing-fetch
warnings appear in the attempt; failure to write local history is exit 74.

## Hard Pre-Transfer Gate

Every project and prewarm run completes a local, fail-closed configuration scan
before any SSH, lease acquisition, bundle upload, patch or untracked archive
transfer. Recursive module snapshots must pass too. The scanner checks the
selected commit's tree and the configuration history that the next bundle will
transfer, including merge-parent changes and later-deleted files. Known bundle
bases exclude already-remote history; a first transfer scans full history once,
then reuses content-addressed clean-blob verdicts. Worktree runs additionally
check staged blobs, changed working files and nonignored untracked files before
constructing upload archives.

Patterns include `*.properties`, `.env*`, `*.gradle`, `*.gradle.kts`,
`*.yml`, `*.yaml`, `*.toml`, `*.ini`, `*.cfg`, `*.conf`, `*.json`, `*.plist`,
`*.xcconfig`, `*.strings`, and JavaScript/TypeScript, Java/Kotlin, Swift and
Objective-C source files. Binary plists are decoded locally. A configuration
symlink is allowed only when it resolves inside the scanned repository to a
tracked regular file; escaping, untracked, ignored, missing and non-file targets
fail closed. Unavailable blobs/parsers also fail closed. Module scans use the
same ancestor-object fallback as export staging, without repairing source
repositories. Known private paths and their history are rejected by filename
before any configuration contents are read. The npm gates remain in force, so
an allow entry cannot authorize private files or npm credentials.

The transfer detector reuses the nightly audit's literal parsing but applies
key-name DSL heuristics only to Gradle build configuration. JSON, YAML, TOML,
plist and xcconfig keys require either an exact strong credential name with a
nonblank non-reference string literal, or a separator-delimited weak credential
token whose literal is at least eight non-whitespace characters and looks
secret-like. Generic `key`, camelCase fragments such as `passStart`, and `author`
are not credential names. Asset-catalog `Contents.json`, localization JSON,
`*.strings`, plain source, and generated dependency lockfiles use value-shape
detectors only. Package names and `node_modules/` dependency paths are never
credential keys.

PEM private-key markers, AKIA-style access keys, JWTs, URLs with embedded
user/password credentials, and `_authToken`/`_auth` assignments are refused
even without a matching field name. Blank values, environment references such
as `${ENV}`, source variable/method references, booleans, nulls and public URLs
are not credential literals. Generated lockfiles retain all of these shape
checks while skipping key-name heuristics.

On refusal, diagnostics contain only **path, key name and count**, never the
suspected value. Use a source-only export with these fields blanked. Blanking
only the current tree is insufficient if the source history still contains
credentials. Alternatively, the owner can document a proven non-secret with
an exact repo-level allow entry below: `repoId` is the normalized-origin (or
Git common-directory) identity from `storeIdentity(repo)` **without** a project
override, `path` and `key` are exact, and `reason` records the proof. There is no
CLI or environment bypass and no wildcard allow. Do not add credential values
to the entry. Approved entries remain repository-, path-, and detector-specific;
test fixture exceptions do not weaken the corresponding value-shape detector
elsewhere.

<!-- devbox-nonsecret-allow -->
```json
[
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "apps/android/app/src/test/java/com/videoagent/app/BlobUploadRoutingTest.java",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK upload-routing test fixture exercises redacted URL handling with a synthetic credential-shaped URL."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "apps/app-ui/test/upload-routing.test.ts",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK upload-routing test fixture exercises redacted URL handling with a synthetic credential-shaped URL."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "apps/ios/Packages/AgentKit/Tests/AgentClientTests/BlobUploadURLTests.swift",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK upload-routing test fixture exercises redacted URL handling with a synthetic credential-shaped URL."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "services/agent/test/director-bridge.test.ts",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK director-bridge test fixture validates rejection of a synthetic credential-shaped URL."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "services/agent/test/employee-profile.test.ts",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK employee-profile test fixture validates synthetic identity-provider URLs."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "services/agent/test/employee-session-ingress.test.ts",
    "key": "JWT",
    "reason": "VAK employee-session test fixture validates a synthetic JWT-shaped input."
  },
  {
    "repoId": "id-a53976bd7bafd0216991445b719692d85a4db1b801739ef0ccac0722eec7b205",
    "path": "services/agent/test/employee-sign-in-claims.test.ts",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "VAK employee-sign-in test fixture validates a synthetic identity-provider URL."
  },
  {
    "repoId": "id-f2b50a216f270092e558d06ffd23da41628a3adcdece55d66398b26153f3de8e",
    "path": "lynx-games/tools/effect-relay/check_input.m",
    "key": "EMBEDDED_URL_CREDENTIAL",
    "reason": "The lynx-games effect-relay input checker uses a synthetic credential-shaped URL as rejected test input."
  },
  {
    "repoId": "id-26e536eedee9afa400661964c5e6ae6af4b89be87db960e9434d23e06c5b1b56",
    "path": ".codebase/pipelines/publish-bnpm.yaml",
    "key": "NPM_TOKEN",
    "reason": "The lynx2video pipeline maps NPM_TOKEN to a secret-provider variable name rather than embedding a credential value."
  }
]
```
<!-- /devbox-nonsecret-allow -->

Reviewed non-secret seed exceptions use a separate list below; repository allow entries retain their
existing scope and behavior. Each entry pins the SHA-256 returned by `input-hash`
for the exact seed file bytes or canonical seed tree, the exact relative file
path and detector key, a positive maximum occurrence count, and the review reason.
For one file, `path` is its basename. For a directory, it is the POSIX relative
path within that directory. Matching is exact and case-sensitive; the observed
count must not exceed `count`. Changing any seed bytes invalidates the review,
including a change in another file of the same tree. Private-path, symlink,
parser and binary-plist refusals remain in force.

Both the staged-contents scan and the Git snapshot scan apply these entries.
The snapshot scan validates the staged digest and clean content-only snapshot;
seed files ignored by a seed's own `.gitignore` still enter the snapshot. The
runner hashes and scans its staged copy, which is also the upload source.
Seed review entries must be added by the rules owner after review; the list is
empty by default. The entry shape is
`{ seedSha256: <64 lowercase hex>, path: <relative file>, key: <detector key>, count: <positive integer>, reason: <review proof> }`.

<!-- devbox-seed-allow -->
```json
[]
```
<!-- /devbox-seed-allow -->


Runner output additionally masks these credential assignment families,
multiline PEM private-key output and AKIA-style keys before streaming or
writing shard logs. Commands must still never deliberately emit credentials;
redaction cannot identify arbitrary unlabeled sensitive strings.

## Nightly prewarm

`prewarm --project P --repo PATH --ref main --command '<build cmd>' [--need CAP] [--wait-idle MIN]`
uses the same source checks, incremental store sync, persistent worktrees,
space guards and supervised cleanup as a regular run. Its default ref is
`main` and task is `prewarm`. It runs once per idle eligible CN box, preferring
an eligible light slot and then the most recently used slot in that pool for
the project. When no light slot has the required capabilities, it uses the
most recently used eligible heavy slot. The build runs under `nice -n 10`.

Use `--host IP` to prewarm only that box:

```sh
node scripts/devbox-run.mjs prewarm --project video-agent --repo "$PWD" \
  --ref main --host 192.0.2.10 --command 'npm run build'
```

`--host` is a single value; when repeated, the last value wins. An unknown
host or one with no open mapped slot satisfying capabilities and
`--exclude-host`/`--exclude-slot` is refused with an error. Placement stays
within the selected host; omitting `--host` keeps all eligible CN boxes.

Prewarm uses only nonblocking `res take`, never `wait` or `wait-pool`. A held
heavy or light slot makes the box busy; quarantined boxes are also skipped.
It rechecks holder and quarantine state after taking its own slot and returns
it without starting a command if another holder appeared. By default prewarm
never waits for a busy box to become idle. Input prewarm checks the cache on each
host in parallel, with a 10-second per-host deadline for the lock, root lookup,
and hash verification. A timed-out check is recorded in `prewarm.hosts[].cacheCheck`
and does not count as a cache hit. With `--wait-idle MIN` (greater than 0, up to
120), if no host that needs work is idle, prewarm polls for one without holding a
lease. The wait is capped by and deducted from `--queue-timeout`.

`summary.json` records `prewarm.seededHostCount`, `prewarm.seededHosts`,
`prewarm.alreadyCachedHosts`, `prewarm.warmedHosts` (completed commands), and
`prewarm.hosts` with per-host outcomes and reasons. Zero hosts seeded is not a
successful input prewarm unless all eligible hosts have all requested inputs:
in that case a live verification reports `already-cached` without uploading.
Otherwise a no-work prewarm exits 75 with `nothing-seeded`, even if no shards
were started. No open slot matching the requested capabilities is a hard error,
not `nothing-seeded`. A command-only prewarm must complete its command on at
least one host to succeed. Prewarm does not move a failed attempt to another box,
rerun it, or accept unit sharding.
New arrivals can still start after the idle check; niceness limits interference.
This command is intended for a nightly-review caller. The runner does not
install or schedule a nightly job.

A successful rerun sets `flaky: true` and appends project, task, command hash,
shard, both hosts and time to `_shared/flaky-log.jsonl`. Without
`--allow-flaky`, the original failure remains the exit status. Artifact readback
failures are recorded separately and preserve the command exit. Artifact tars retain relative names;
inspect with `tar -tf` and extract them into a destination you choose.

## Shared storage and incremental builds

The registry's five-column `resources.tsv` supplies one `devbox-host-<label>` row
per migrated host, with an unambiguous `<user>@<ip>`, capabilities and optional
`root=/absolute/runner/path` in its description. Hardware remains in the hourly
probe cache. `res slot-host ID` returns JSON containing slot, host, user, target,
root, caps, category and hourly hardware facts; callers must treat lease IDs as opaque. Legacy numbered
rows and aliases remain resolvable during migration. The runner never guesses an SSH
account or uses rows with `never` or `ask-user` policy.

Root discovery tries `/data00/home/<user>/devbox-run`, then
`/data00/<user>/devbox-run`, then `~/devbox-run`, choosing the first directory
that exists or can be created and accepts a temporary file. This prefers the
data disk and never uses sudo. Its layout is:

```text
<root>/repos/<project>/<repo>          one bare Git object store
<root>/wt/<project>/<repo>/<slot>      persistent detached Git worktree
<root>/shared/gradle                  GRADLE_USER_HOME
<root>/shared/npm                     npm_config_cache
<root>/shared/pnpm                    PNPM_STORE_DIR
<root>/shared/ccache                  CCACHE_DIR (CCACHE_MAXSIZE=20G)
<root>/shared/pip                     PIP_CACHE_DIR
<root>/shared/toolchains              DEVBOX_TOOLCHAINS
<root>/runs/<run-id>                  process identity and cleanup receipts
```

The first transfer sends a Git bundle of the requested commit and its history.
Later transfers use only locally readable ancestors of the requested commit as
bundle prerequisites. If packing fails, the runner tries a smaller set when
possible, then a self-contained bundle. When the requested object is already
present, no bundle is sent. A temporary local bare
repository references the source's objects without modifying its refs or
copying its Git configuration. A per-repository remote flock serializes fetch,
worktree changes and garbage collection. No remote Git login is needed.

Temporary export alternates use canonical absolute paths. Recursive module
exports also include their ancestor repositories' object directories: locally
assembled module stores can have missing blobs that exist in a superproject's
packed objects. This fallback adds those stores to staging and exports only
the selected commit's reachable graph. Source alternates, refs and
configuration stay untouched.

Before staging alternates, the runner detects partial-clone markers in the source
and in Git's recursively resolved alternate stores (`remote.*.promisor`,
`extensions.partialClone`, or `.promisor` packs). For a partial donor it checks
`rev-list --objects --missing=print <pin>` with lazy fetching and network
protocols disabled. If a submodule pin is incomplete, the main mini fetches the
pin without a filter into a temporary bare repository. It uses a local origin
only after verifying the pin's complete history offline. If a local origin is
itself a partial clone with incomplete history, the runner follows its promisor
remote, up to three local repositories, and stops on cycles. It checks the
fetched objects offline before using them for the scan and bundle. The source's refs, configuration and objects
stay untouched. If hydration fails, use a task-owned full clone/borrower to
hydrate and recheck the pin before retrying.
Submodule reference stores also require a complete pinned graph before cloning.
The bundle repro helper applies the same guard, and remote worktree preparation
checks its bare donor before modifying or creating a checkout.

Bundle packing failures, including recovered attempts, report `bundleFailures`
in the log and attempt summary; terminal errors also include `bundleDiagnostics`:
source repository, exact Git argv and executable, working
directory, relevant environment names (only allowlisted path/config values),
and the export's recursively resolved alternates chain. Other Git environment
values are omitted. This distinguishes a module-object failure from a
superproject failure even after the top-level bundle already transferred.
`node scripts/test/devbox-bundle-repro.mjs --repo PATH --ref COMMIT
--parent-objects OBJECT_DIR --out SCRATCH_DIR` exercises the exact `makeBundle`
path without modifying the source; it retains a scratch bundle and receipt.
Use the normal local-heavy lane wrapper for a substantial packing probe.

Checkout resets tracked files to the requested commit and removes only the
previous overlay's uploaded untracked files. It leaves build outputs,
`node_modules`, `.gradle`, and other generated files in place. It does not run
`git clean -fdx`. Unchanged tracked files retain their mtimes. A worktree
with no staged changes or transferable edits uses the `HEAD` snapshot without
creating a patch or untracked archive. Snapshots do not scan submodule working
trees; `--submodules` transfers committed pins only. For tracked edits, Git
generates a binary patch and allows up to five minutes without patch output
before reporting a stalled diff. Worktree snapshots disable LFS clean/process
conversion for change detection, patch generation and local source scans. A
private temporary index invalidates cached LFS file metadata,
so Git compares the bytes even when the original index considers them clean.
It restores each LFS entry's `skip-worktree` and `assume-unchanged` flags.
Sparse paths therefore remain in the committed tree, and local edits hidden by
these flags remain excluded from the overlay. Pointer findings in those
committed paths produce a warning rather than changing the index flags.
A hydrated file whose bytes match its committed pointer (SHA-256 and size) is not
part of the patch. The slot keeps such files between runs: checkout moves the
verified files into `devbox-lfs/` in the slot's Git worktree directory, resets
the tree, then checks their SHA-256 again and moves them back. Only content the
slot lacks is sent, as one compressed archive (`lfsContent` phase). The working
tree and index end up as if a binary patch had been applied. Runs on an exact
ref get pointer text and leave the kept files in place. Content that no run used
for seven days is deleted, and unneeded content at once below 73 GiB free disk.
`attempts[].lfs` records `files`, `bytes`, `sentFiles` and `sentBytes`.
Edited LFS files still travel in the patch. Hydrated LFS files therefore carry
their working-tree bytes, including when Git's normal clean filter would hide a difference from HEAD.
These settings are command-scoped; other clean filters still run and the
source repository's index and configuration are preserved. Unhydrated LFS
pointers in ordinary tracked or nonignored untracked worktree files are refused before
any SSH or lease acquisition, with up to 20 paths and the total remainder.
HEAD and other exact refs transfer the committed pointer text of LFS paths
unchanged and warn with the paths (committed LFS blobs are always pointers);
use `--ref worktree` with hydrated files when the build needs file content.
Both current Git LFS and legacy `hawser.github.com/spec/v1` pointers are
recognized. Worktree transfers of repositories that intentionally keep pointer text can use
`--allow-lfs-pointers`; it permits the text and records the choice in the run
summary. Worktree pointer reads open each directory relative to the repository
root without following symlinks in parent directories.
It applies the patch to both the remote index and checkout,
so the next reset also removes staged additions. It uploads a tar of `git ls-files --others
--exclude-standard`. Keep generated caches ignored by Git so they do not
become upload overlays. Each project name selects one source store, including across linked worktrees.
The store id is a hash of the project name only, so all repositories under one
name share the store and the slot checkouts. That is normal for most projects.
A project in `singleRepositoryProjects` in `references/kit-config.json` uses one
repository: `origin` is its normalized origin (host and path, without transport,
user or `.git`) and `rootCommit` is its first commit. For such a project the
runner refuses, before it takes a slot, a `--repo` with another network origin
that does not contain `rootCommit`. Use a separate project name for it. URL forms,
forks and moved remotes pass. A shallow clone passes only with the registered
origin. A repository without a network origin passes with one warning line.
Without a project, the runner hashes the normalized origin (host in
lowercase, without transport, user or trailing `.git`). With no origin it hashes
the real path of the Git common directory. On a box with an older basename
store, the runner records a matching store in place when it can verify shared
history in the project namespace. Existing worktree links remain usable.

The slot-root `.devbox-run.json` receipt remains readable by jobs via
`DEVBOX_RUN_RECEIPT`. Checkout idempotently adds `/.devbox-run.json` to the file
resolved by `git rev-parse --git-path info/exclude`, under the repository lock.
Linked worktrees share that common-directory exclude; existing rules are
preserved. The receipt therefore does not make `git status --porcelain` dirty
and does not need a tracked `.gitignore` change. Its generated environment path
takes precedence over a conflicting `--env` value.

With `--submodules`, initialize the pinned repositories locally before running.
The runner reads the gitlinks from the selected superproject commit and feeds
each pin and its ancestors from local Git objects. Each box holds one bare
store per submodule identity, derived from the selected parent's pinned
`.gitmodules` URL rather than a source clone's local-mirror origin. Relative
nested URLs resolve against the parent's declared origin; equivalent SCP/SSH
URL forms share a store. Slot clones reference that store. Each level uses
a local URL and file-only Git transport. Uncommitted submodule changes and the
LFS object store are outside the snapshot; pinned module trees containing LFS
pointers transfer as before with a bounded warning naming the submodule, its
pin and the pointer paths. Hydrated submodule worktree edits are not included;
pin a commit containing file content when the build requires these assets.
The summary records module pointer findings in `submoduleLfsPointers`.
Attempt records include the superproject
repository path and transferred bundle bytes (`submoduleBundleBytes` for modules,
absent or zero on a warm run).

`--reference` attaches alternates only when Git creates a clone. Before updating
an existing slot clone, the runner verifies the pin in the currently selected
bare store after feeding. A missing pin triggers one self-contained bundle
refeed and a second verification; persistent absence stops preparation. It then
imports an absent clone pin from that exact local store, with tags,
recursive fetching and network protocols disabled. This also repairs legacy
clones borrowing from an earlier store identity without modifying their origin,
alternates or source repositories. Missing-store and failed-slot-import errors
are distinguished before the command starts; a clean same-pin run still skips
checkout and import entirely.

A tracked registry-only `.npmrc` is accepted. The selected tree plus staged,
modified and untracked worktree configuration are checked for credential
settings and token expansions before leasing. After target-store inspection,
historical configuration scanning uses the same exclusions as the next bundle:
only commits not reachable from the usable remote bases are checked. A first
transfer has no base and scans the full history. If bundle packing falls back to
fewer bases or a self-contained bundle, the scanner expands its history range
before that attempt. No bundle bytes are uploaded until this check passes.

Blob contents are read through one `git cat-file --batch` process per scan, with
binary framing preserved for plist parsing. Zero-finding blob OIDs are appended
to `<state>/scan-cache/<scanner-version>/<repo-id>.oids`; the version component
invalidates old clean verdicts when rules change. Blobs with any finding remain
uncached even when a repo-level nonsecret allow entry suppresses the refusal, so
allow-list edits take effect without cache invalidation. Staged and worktree
files retain their direct checks. Each scan keeps the 300-second hard limit; a
timeout reports its last phase and discovered, processed and cached blob counts.
Refusals and timeout diagnostics contain only paths, setting names and counts.
Other private-file path rules still apply. Set `DEVBOX_CACHE_DIR` to an existing
private directory to keep the runner's scan cache, host, affinity and flaky
records there while using public res for leases.

Machine-generated dependency manifests (`package-lock.json`,
`npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `Podfile.lock`,
`Gemfile.lock`, `Cargo.lock`, `poetry.lock`, `gradle.lockfile` and
`Package.resolved`) do not use credential-like key-name heuristics: dependency
names such as `js-tokens` and `path-key` are not settings. They still reject
private-key blocks, access-key and JWT shapes, registry URLs with embedded
user/password credentials, and literal `_authToken`/`_auth` assignments. Valid
JSON likewise applies key-name checks only to non-reference string values, and
skips dependency maps and `node_modules/...` subtrees rather than interpreting
package names or dependency paths as configuration keys.

`_shared/devbox-affinity.json` remembers the last host and slot for each key.
Caller-supplied keys are scoped to repository/project identity and ref family,
so unrelated jobs using the same name do not inherit each other's placement.
Remembered affinity is used only after the matching slot receipt verifies a
worktree for that scoped key; a missing receipt invalidates the cached marker
before controller acquisition. `--warm-family` scopes controller warmth to the
runner's ref family when supported. Explicit slot/host preferences remain soft and
fresh spare-capacity ranking limits affinity to hosts within 50% of the best
compatible headroom. Explicit `--warm-cost` still uses wait-plus-rebuild placement.
The runner passes the remembered eligible slot through `--prefer-slot` when
advertised by `res wait-pool`. Older controllers first try that slot without
waiting, then use the pool. It passes `--prefer-host` and `--need` only when
the controller's usage advertises them. With an older controller, a mismatching
pool selection is returned before a normal `res wait` for an eligible slot.
The controller remains responsible for lease ownership and queue arbitration.

`_shared/devbox-hosts.json` is keyed by IP. Each entry contains `user`, `root`,
`fs`, `freeGiB`, `totalGiB`, `cores`, `memGiB`, and `probedAt` (UTC). Writes merge
per host and publish atomically. Stale hardware/disk probes refresh after one
hour, with a ten-second deadline for cached roots and a one-minute failure
backoff. Dynamic leases refresh these facts independently of admission metrics;
a registered `root=` pins the workspace and the filesystem the probe measures.
A failed refresh retains last-known facts without renewing their age; missing
initial facts fail rather than inventing eight cores. Free
space is checked on the workspace filesystem for every run. Consumers label
expired probe measurements stale and prefer fresh admission metrics for placement.

`_shared/devbox-toolchains.json` stores tool paths and versions (`clang++`, `clang`, `c++`)
with the registered target and a separate one-hour freshness window. The lease sweep
and `devbox-run --need cxx` refresh these read-only SSH observations when needed;
`res slot-host` exposes `tools`, `toolchainsAt` and the effective `caps`. `res place`
uses the cached capability without SSH. Run `node scripts/devbox-run.mjs probe-toolchains`
for a fresh read-only diagnosis across registered open CN hosts, even those not
currently admitting leases. This command does not update the cache or install anything.

## VE Android Source-Only Recipe

Use the skill's `scripts/devbox-export.mjs` for VE and Lynx source exports. The
retired project-private T152 preparation scripts are not exporter entry points.
The exporter resolves local Git objects, including unpushed commits, and creates
one sanitized parentless repository at `<out>/source`. It writes provenance and
count-only audit receipts beside that repository. Use a fresh output directory
outside the source and every dependency donor.

```sh
node scripts/devbox-export.mjs \
  --repo /absolute/path/to/tiktok_vesdk \
  --ref LOCAL_BRANCH_OR_COMMIT \
  --profile vesdk-mainline \
  --out /absolute/task/path/fresh-export
```

Choose `lynx-view` for Lynx. Versioned reviewed lists live in
`references/devbox-export-profiles/{vesdk-mainline,lynx-view}.json`. Only an
`approved` entry may act. Baseline configuration and path-removal proposals remain `proposed` and
fail closed until the owner records the user's review. History does not confer
approval. Unresolved runner blockers, precise value-shape hits, changed anchors, missing
count pins and missing objects fail closed. Entropy-only and other heuristic
findings that the unchanged runner would accept are report-only. Failure removes the staged
source tree and leaves diagnostics containing paths, fields, detectors, lines
and counts; it creates no transferable repository.

The three approved Bach header layouts are:

- `native-deps/bach-sdk/pub/inc/smash/avatar_base_model.h`
- `ecache/ttbin/android/BachSDK_android/*/inc/smash/avatar_base_model.h`
- `bach/*/inc/smash/avatar_base_model.h`

At every retained matching header, require exactly one ordinary string literal
initializer of `std::string m_authCode`, replace only that initializer with `""`,
and preserve the declaration and donor bytes. Empty initializers are verified
no-ops. Duplicate declarations, expressions and concatenated literals fail.
This rule applies to whichever binary Bach headers are staged; it does not
remove `Dependencies/bach`. Android uses binary TTBin Bach with
`USE_BACH_SOURCE=0`, resolved normally on the devbox.

Pass `--dependencies /absolute/task/path/dependencies.json` to include separately
staged dependency sources. A manifest is an array of either local Git inputs or
unpacked directory inputs, each with an explicit payload-relative prefix:

```json
[
  {"repo":"/absolute/local/dependency-repo","ref":"LOCAL_COMMIT","prefix":"native-deps/engine"},
  {"dir":"/absolute/local/unpacked-bach","prefix":"native-deps/bach-sdk","expectedBachHeaders":["pub/inc/smash/avatar_base_model.h"]}
]
```

Directories are donors, never edited in place. Supply `expectedBachHeaders` for
all header copies expected from a dependency package; absent copies fail.
Archive workflows must unpack the named dependency into a task-owned directory
and sanitize its retained members through this entry point before packaging or
transfer. Raw dependency archives and pointer-only directory inputs are not
qualified by a source-only Git bundle. A Git submodule is accepted only when its
explicit dependency ref matches the superproject's pinned object; its source
is flattened into the sanitized snapshot without donor history.

The exporter filters machine-only paths, login/signing files and profile
exclusions before reading their contents. It preserves relative in-tree symlinks
as symlinks without following them; absolute, escaping, forbidden-target and
missing-target links fail closed unless their exact paths are approved for staged
removal. Symlink classifications appear in the audit receipt. It retains tracked build assets and
test binaries. For every retained path selected by `.gitattributes` as LFS, and
every retained LFS pointer, it locates the local object and verifies its pointer
OID and size before hydration. Missing or mismatched objects fail. The Android
profiles omit `proj/ios/`; there is no sticker ZIP whitelist. Hydrated bytes are
stored directly in the parentless Git snapshot, so the unchanged runner's
snapshot and bundle carry them. The export manifest records named asset OIDs
and sizes; it never hashes credential values.

Lynx T139 inputs are supported by the `lynx-view` profile: local unpushed targetSdk
commits, all retained LFS ZIPs including the Android sticker packages, and build
environment names `ORG_GRADLE_PROJECT_VEMO_SOURCE_VMSDK_VERSION`,
`WEBVIEW_ENABLE_TEST_HOOKS`, and `USE_BACH_SOURCE`. Pass the selected values to the
runner/build command; profile and provenance files contain names only. Never
upload machine Gradle configuration or caches. A normal dependency command that
requires unavailable login is an access blocker.

Both unchanged runner transfer scopes are run on a successful output before it
is marked `passed`. Invoke `devbox-run` with `--repo <out>/source --ref HEAD` only
after that success. Its transfer gate remains the final check; no live registry,
runner configuration or gate exemption is changed. Source export qualification
alone is not whole-app compilation or device acceptance.

Compiled source is never rewritten by name (2026-11-19, BC-152): blanking a string literal because its NAME looks
like a credential label changed program behaviour (key-name literals in C++ were emptied; the S21 demo crashed at
start). In compiled source (C/C++/ObjC/Java/Kotlin/Swift) the sanitizer rewrites only precise value-shape hits, and
each rewrite is on a reviewed list (path, field, count, reason; no values). Everything else that looks suspicious is
resolved as a reviewed KEEP entry with a structural anchor, or the export fails closed; the entropy heuristic is
report-only. Home-directory path literals are kept. A rewrite in a non-compiled file that ships inside the APK must
be handled before packaging. A declared test overlay (for example targetSdk) is allowed when the manifest records
its hash. Device eligibility: only packages exported with these rules (vesdk T191b and later; accepted on the S21
by Lynx T125) may be installed on a device. Packages from earlier devbox exports (T116, T119, T123, T176, T182,
T183, T190, T190b) stay banned from devices.

Entropy exemption and KEEP maintenance (2026-11-19, vesdk T199): the high-entropy heuristic alone exempts a whole
value that matches `^[a-z][a-z0-9]*(_[a-z0-9]+){2,}$`, is at least 80% ASCII letters, has no segment longer than 20
characters and no segment of 12 or more characters made only of hex digits. No lowercasing, prefix stripping or
substring tests to obtain an exemption. Private-key blocks, access-key ids, JWTs, URL credentials and known
credential prefixes (`sk_`, `ak_`) are checked independently and are never exempted this way. KEEP is a reviewed
exception (structural symbol plus literal ordinal), not an inventory of benign literals: delete an entry only after
confirming the unchanged policy accepts its literal in every supported ref and the export keeps its bytes; never add
broad path, digest, alphabet, command-id or test-file exemptions. The vesdk list went from 154 to 59 entries; the
rest stay as explicit reviewed exceptions.

Tracked test resources are build inputs (2026-11-19, vesdk T203): the export keeps all tracked assets and binary
test resources except the signing/private file suffixes, and exports Git LFS files as real payloads verified against
the pointer's sha256 and size (fetched through the repository's normal remote; no auth transplant). PREP fails if a
retained LFS object is missing, mismatched, or still a pointer. Hydrated files are recorded as `[hydratedLfs]` in
the manifest. The text sanitizer never runs on binary bytes; key-shape hits inside binary payloads are reported by
name and count in the audit receipt and sent to the rules owner, and the devbox-run transfer gate still decides.
The earlier recipe had excluded 14 tracked sticker/test ZIPs, which is why packages lacked them.


## Cleanup and space guard

Before transfer and again before launching the command, the runner requires 53 GiB free: 33 GiB reserve plus 20 GiB
for a slot. Below 73 GiB (reserve plus 40 GiB), it first checks for worktrees
unused for seven days and tries garbage collection. It returns a slot rejected
by the guard and retries another eligible slot once, preferring another box.

`gc [--host IP] [--days N]` finds worktrees recorded by this runner that have
not been used for N days (default 7, minimum 1). It tries to lease their slots
without waiting, rechecks their timestamps after leasing, removes expired
worktrees and their build outputs, then runs `git worktree prune` and
`git gc --auto` with automatic detaching disabled. Docker cleanup uses only
`docker image prune --force` (dangling images); it does not prune volumes or
all unused images. Shared caches and toolchains remain. The result prints the
change in filesystem free space; concurrent activity can affect that number.
Busy, retired, unregistered and approval-required slots are skipped.

A wrapper can cancel its run by saving the UUID printed as `runId=...` at
launch and calling `node scripts/devbox-run.mjs stop --out DIR --run-id UUID`.
The runner also writes the UUID to `DIR/run.json`. Use a fresh directory for each
run. The stop command checks the receipt and writes a UUID-specific request.
Active shard receipts are written before remote launch and list every control
directory the shard used, across retries and seed commands. Retained receipts and
UUID-matched durable cleanup-pending/hold records also support recovery after
a local holder dies.

Stop accounts for **every attempt**, even if its slot was already returned. It first
reads the job's own control directory and run UUID. Only if that job is still
running does it signal the recorded group: TERM, two seconds, then KILL as needed
within a 20-second window. Identity checks match the recorded leader start time
and session before signalling. A slot's new holder, its processes and its lease
are never touched. Stop also waits for the runner to finish, because a live
runner can still start work. `DIR/stop-result.json` gives each attempt one status:

| `status` | Meaning |
| --- | --- |
| `confirmed-gone` | The job ran; no group, supervisor, UUID-specific process or unit, or container of the job is left |
| `never-launched` | No job was started. A prepared control is also cancelled, so a late launch is refused |
| `unconfirmed` | Still running, unreachable, or the evidence is missing or unreadable |

If no job was started at all, stop exits 0, sets `nothingLaunched` and prints
`nothing launched: run UUID started no remote job`. Runs from older runners recorded
less: an earlier attempt, or a run without a summary, is `unconfirmed`.

A lease is returned only when every job this run put on that slot is gone. One
shard's failure does not skip others. At most six stop connections are open per
host, and remote confirmation ends after 80 seconds, so that lease returns also fit
in the two minutes that suite brokers allow. What was not reached is `unconfirmed`.

Unconfirmed cleanup is tried up to four times (within 80 seconds for `stop`,
60 for the runner). If a lease is still held after that, `stop`, and a runner that
was signalled or hit a time limit, **exit 76** and print one line per lease:

```text
KEPT LEASE: lease=HOLDER host=IP slot=SLOT remote cleanup unconfirmed; finish with: COMMAND
```

Run COMMAND to finish; it is safe to repeat. The lease and the cleanup-pending
marker stay until the remote processes and containers are confirmed gone. `summary.json` lists
`keptLeases` and keeps the original code in `stopExit`; `stop-result.json` lists
`kept`. A run that ends on its own keeps its own exit code but prints the same
line. Exit 70 from `stop` means that something is `unconfirmed` but no lease is
held, or that a lease return failed. `heavy-build.sh` passes 76 through when it is cancelled.

`run-all.mjs` and `land.mjs` pass TERM, INT, HUP and timeout through an
owned cancellation path. The detached suite cleanup broker keeps the runner's
pipes open and requests the same cleanup if the suite or gate owner dies.
Use the `fixture evidence:` directory printed at dispatch: its parent contains
`cleanup-status.json` for interrupted or retained runs, and the devbox subdirectory
contains the UUID-specific `stop-*.json` receipts. The `KEPT LEASE` lines are
printed again with the `suite cleanup UNVERIFIED` error. A failed cleanup check leaves
the exact unverified reservation in place; it is not permission to reclaim other
holders or infer remote cleanup from a missing process on the main mini.
Sending TERM to a PID recovered from an old file can stop a different task.

Every command starts a new session and process group using `setsid(2)`. A Linux subreaper
outside that group continuously reaps adopted children, records process
identity, and enforces a remote deadline even when the local connection is
lost. Signals, timeout and normal completion all stop remaining descendants.
Cleanup writes a cancellation marker, signals the recorded group and supervisor,
and confirms that the group and supervisor are gone before artifact retrieval and `res return`.
If the remote command's SSH session drops with exit 255, the runner opens
up to three read-only reconnects. If the remote process group is confirmed gone,
the runner returns the slot and preserves the command's transport exit status.
If it is still running or cleanup cannot be proven, the runner retains the slot
and records the exact UUID-scoped stop command. The reconnect never requests
cancellation, unless the run itself was stopped: `ssh` also exits 255 when
the runner signals it, so a stopped run always requests cleanup. An explicit `stop` can use the retained run receipt after the
local runner exits. It verifies the slot holder, requests remote cleanup and
returns the slot after confirmation.

### Docker containers of a job

A container belongs to the Docker daemon, so ending the job's processes does not end
it. After every job (normal end, signal, timeout, `stop`) and before the slot is
returned, cleanup removes the containers of that job: `docker stop -t 4`, then
`docker rm -f`. Volumes are kept. **A job must label each container it starts:**

```sh
docker run --label "$DEVBOX_RUN_CONTAINER_LABEL" ...
docker create --label "$DEVBOX_RUN_CONTAINER_LABEL" ...
```

The runner exports `DEVBOX_RUN_CONTAINER_LABEL` as `devbox-run.control=UUID`. The UUID
is the job's control directory, not the `runId`: shards of one run can share a host.
In a script that also runs elsewhere, use
`${DEVBOX_RUN_CONTAINER_LABEL:+--label "$DEVBOX_RUN_CONTAINER_LABEL"}`. Do not put it on
an image (`docker build --label`), because every container of that image inherits it.

| Evidence | Action |
| --- | --- |
| Label of this job | Removed, in any state |
| No label, bind mount from this job's run directory | Removed |
| No label, bind mount from the slot workspace, created while this job ran | Removed |
| Label of another job | Never touched |
| Anything else: a mount of a parent directory, a similar name, created before or after the job | Never touched. Listed if created during the job or mounted from its workspace |

`stop-result.json` and `containerCleanup` in the run summary give `containers` (still
left; `null` means unknown), `removedContainers`, `unownedContainers` (up to 20) and
`containerError`. If Docker does not answer or a container cannot be removed within 15
seconds, cleanup is unconfirmed: the lease is kept, as for a process. The lease sweep
and `check-cleanup-pending` only count containers; they never remove one. `dockerAccessDenied`
means that this user cannot open the Docker socket, so containers started with `sudo`
were not checked. Without a Docker socket no command is run.

No job in this kit leaves a container for a later step, so there is no opt-out.
`gc` maintenance lists containers in state `created` or `exited` that are older than
a day as `staleContainers`. It does not delete them.

### Retain Artifacts For Devbox Consumers

`--artifact-fetch all` is the default and returns the usual shard tar archive,
with a SHA-256 verified on both ends. `--artifact-fetch manifest` instead
returns `shard-N-attempt-M.manifest.json`, containing the source commit, host,
slot, run receipt directory, and each selected file's `name`, `size`, and
`sha256`. Existing workspace-relative artifact globs and transfer checks apply.

All mode announces the exact uncompressed tar size before transferring archive
bytes. Sets below 32 MiB use the base direct stream, with no archive spool or
extra SSH round trip. If a small stream breaks, the runner stages the archive
when disk space permits and resumes from the received offset. Larger sets stage
in the UUID receipt directory and use one independent SSH range stream by
default. Opt-in `--artifact-streams 2..4` uses parallel ranges for archives at
least 64 MiB, with compression off and AES-128-GCM preferred. The stream budget
decreases with shard count; eight or more shards keep one stream each.

If staging would break the 53 GiB reserve, the runner keeps the direct stream
at every size. It still uses the announced size for its timeout and verifies
SHA-256. Progress says `not resumable (low disk)`; the phase record stores
`resumable: false` and `reason: "low disk"`. A broken low-disk stream cannot
retain an archive or resume. A digest mismatch discards the local bytes and
allows one full direct restart.

Broken or timed-out ranges append from their received offset, with up to three
resumes across the attempt. Each new connection gets the size-scaled timeout
above. A SHA-256 mismatch discards the local bytes and allows one full restart.
The remote archive stays until local verification succeeds. Progress prints
received bytes, percent and average MB/s every 30 seconds; the attempt records
`phaseTimings.transferOut.averageMBps`, `resumeCount`, `restartCount` and bytes.
The command timeout ends before artifact readback and cleanup.

An exhausted staged readback preserves the command's exit status, records
`artifactExit` and `retainedRemotely`, keeps local partial files, and writes an
archive recovery manifest plus the exact `fetch-artifact` command in the log
and `attempt.fetchArtifactCommand`. Fetch that manifest with
`--name artifact-archive.tar` to retrieve the immutable tar. Archive receipts
follow the same TTL, disk accounting, `list-retained` and `retire-artifacts`
rules as named copies. Low-disk failures and collection failures before a
verified archive exists explicitly report `retainedRemotely: false` and
`artifactsLeft`, including the workspace path and requested patterns. Those
files remain only until slot reuse. The base runner has no fetch-by-path
subcommand; `fetch-artifact` requires a retained manifest.

```sh
node scripts/devbox-run.mjs --project PROJECT --task TASK --repo REPO \
  --artifact 'build/*.apk' --artifact-fetch manifest --out RESULTS \
  -- BUILD_COMMAND
node scripts/devbox-run.mjs fetch-artifact \
  --manifest RESULTS/shard-1-attempt-1.manifest.json \
  --name build/app.apk --out /absolute/path/app.apk --timeout 15
```

`--retain-hours HOURS` sets artifact retention to >0 and <=72 hours (default 24).
Default `--artifact-fetch all` behavior on failure is unchanged: requested
artifacts are collected and read back even when the command exits non-zero.
In manifest mode only, failed commands do not retain artifact copies unless
`--retain-on-fail` is set. Without that opt-in, the attempt falls back to normal
readback (`attempt.artifactFetchFallback=all`) so logs/reports are not lost.
The runner copies selected regular files into the UUID receipt directory's
`artifacts/` before releasing its slot. Copies are independent of the reusable
workspace, so later checkout/builds cannot alter the retained bytes. This needs
additional devbox disk space; retention still requires the 53 GiB reserve.
No symlinks or special files are accepted. `fetch-artifact` verifies the retained
UUID/source and size/hash, tries an eligible same-host/user light slot without
waiting, then uses atomic per-host readback permits when that slot is busy or
absent (default two; `DEVBOX_READBACK_LIMIT=1..8`); receipts at `OUT.readback-READBACK_ID.json`
record `readbackAdmission: light-slot | bounded-no-slot`, and the third bounded
read waits for a permit while preserving the 53 GiB disk floor, transfer budgets
and destination no-overwrite checks. Leases and permits return on success,
failure and cancellation; the original slot must remain registered/open for
receipt validation, but need not be free.

A subsequent devbox step can declare each retained file with `--input`, using
its manifest hash and `path=CONTROL/artifacts/NAME`, and `rebuildable=no`. Input
placement then selects the host that actually has those bytes. Fetching is not
required for devbox-only consumers. `gc` expires inactive retained copies,
partial copies and staged archives at the receipt TTL, including legacy receipts
with a 24-hour default. Retained bytes are included in slot disk reservations.
Retirement removes only artifact payloads/metadata, never source worktrees or run
logs, and refuses receipts with live processes. Names are normalized and manifest
collection rejects private-state path components before copying.

```sh
node scripts/devbox-run.mjs list-retained --host HOST_IP
node scripts/devbox-run.mjs retire-artifacts --receipt RUN_UUID --host HOST_IP
```

Explicit retirement takes a same-host light lease and returns it on every exit.
Only retire your task's exact receipt after all consumers finish. Do not retire
another task's artifacts. Fetching itself does not consume/delete a receipt.

### Owner-approved off-root archive

Use `devbox-offroot-archive.py` on the main mini for cold, **project-owned**
paths outside the runner. Record the project owner's approval for the exact
host and directory, including removal if requested. Stop the project's CI,
watchers and other writers first and keep them stopped through readback. This
is not a runner-root sweeper or a live filesystem snapshot. `--approval` records
the decision reference; it does not grant permission on its own.

For example, to archive the VAK CI directory on `.175` without deleting it:

```sh
python3 scripts/devbox-offroot-archive.py ingest \
  --host 10.37.121.175 --slot devbox-cn-light-1 --project video-agent \
  --label vak-ci-20261220 --path '~/vak-ci' --approval '<owner decision ref>' \
  --out /absolute/fresh/vak-ci-receipts
```

Repeat with a **unique label and fresh receipt directory** for each explicitly
approved `~/.cache/vak-*` directory. Do not pass the glob or archive all of
`~/.cache`. The command holds the registered host-bound slot, so choose an open
slot on the stated host (`res devbox-registry`). For an approved retirement,
add `--delete-after-verify` to the **initial** command. No writes to project
files occur without that flag.

On a failed capture, rerun the same command with `--resume` and the original
`--out`, label, path, approval, chunk size, and deletion flag. You can increase
`--timeout-min` without changing the chunk plan. Keep the originals of
`inventory.json` and `chunks/` in that private receipt directory. The tool
refuses source drift instead of mixing two tree versions under one label. If
it reports drift, keep the partial label and use a new label and receipt
directory. If `delete-intent.json` exists, use the deletion-only recovery
procedure below, not `ingest --resume`. The current screen can replay legacy empty checkpoints with the same
`--resume` command, but only if the original request matches, no final/chunk ref
exists, and neither publication nor deletion is recorded locally. It preserves
those receipts under `prior-screen*/` before taking a fresh inventory. If an
older screen published any data or has a nonempty preparation receipt, keep the
old receipts/refs and use a new label for the new screen. For a failed pre-chunk
kit version with no published ref, use a fresh `--out` without `--resume`.

- The source and each selected item must belong to the registered SSH user.
  The tool refuses the home directory itself, ambiguous paths, mountpoints,
  the primary and extra runner roots, and aliases into their mounted storage.
  It refuses a live cwd or open descriptor in scope wherever Linux allows
  inspection. Kernel-protected SSH-user PIDs (for example, non-dumpable SSH
  helpers) are recorded in `liveness.json` and the deletion journal and **do
  not block**. An unreadable ordinary same-UID process still causes refusal.
  These checks are not proof of quiescence across permissions or namespaces.
  The owner must stop project writers before starting and keep them stopped
  until the command returns; the tool never stops a process itself.
- Credential-looking names, contents and symlink targets, browser profiles,
  Git stores, hard links, and device nodes stay in place. The content screen
  looks for private-key blocks, known token shapes, literal secret assignments,
  and literal auth headers or password-bearing URLs. A variable named `token` or
  `authorization`, a placeholder, or opaque binary bytes alone are not a hold.
  Media, native libraries, models and SQLite in ordinary data paths are archived.
  Recognized ZIP, TAR and gzip containers get an additional bounded member
  screen; credentials and recognized containers that cannot be fully inspected
  (e.g. encrypted or over the expansion limit) stay in place. `held.ndjson`
  lists only the paths and reason/rule IDs. The tool does not follow links,
  open known credential files or upload the hold list.
- Credential checks outrank the regenerable rules. Regular files and symlinks
  under `venv`/`.venv`, `site-packages`, `node_modules`, `build`, `dist`,
  `dist-web`, `.gradle`, `DerivedData`, `CMakeFiles`, `target`, and named package
  caches, plus `.pyc` under `__pycache__`, are regenerable. A custom-named
  Python venv also qualifies its symlinks if an owned `pyvenv.cfg` file and
  `bin/` directory identify it; the manifest records the venv root. Sockets
  and FIFOs anywhere are manifest-only stale runtime artifacts; a Unix socket with a
  visible live bind is refused. Directory rules are relative to the requested
  source; do not approve retirement for trees with unique data under those
  names. No regenerable file contents are uploaded. The final ref holds
  `regenerable/NNNNN.ndjson` manifests (relative path, size, rule, non-regular
  type and symlink target where applicable), independently fetched and SHA-256
  checked. The `verified-offroot-lfs` row indexes the manifest paths, hashes
  and counts separately from archive members. A label can contain only
  manifests. Without the flag, regenerable entries stay in place; with it,
  only independently verified, unchanged entries are eligible for deletion.
- The metadata inventory groups paths by top-level subtree and bounds each
  capture by `--chunk-gib` (default 2 GiB) and at most 8,192 candidate files.
  Smaller subtrees can share a chunk. A file larger than the byte budget gets
  a chunk of its own. `--timeout-min` defaults to 60 **per chunk**, not per
  tree; it also bounds each Git/LFS operation. Screening uses a bounded pair
  of workers for small files and screens large files one at a time. A screen
  timeout fails the chunk for retry rather than dropping individual files.
  `host-snapshot.log` streams remote stderr, captured bytes and files, scan
  bytes, regenerable counts, throughput, phase transitions and explicit
  timeouts. Large, small-file-heavy trees can still take hours in total.
- The mini relays only screened tar data using its own private `devbox-archive`
  Git/LFS access. Each chunk is a separate zstd tar stream with consecutive
  `part-NNNN` objects of at most 512 MiB, saved under
  `offroot-chunks/<host>/<project>/<label>/<chunk>`. After independent
  ref/LFS fetch and SHA-256 checks of parts and members, the mini saves a
  durable checkpoint. Resume skips that chunk without capturing or uploading
  it again; if interrupted after push but before checkpoint, it recovers via
  independent readback. Keep those chunk refs: the immutable completed label
  at `offroot/<host>/<project>/<label>` pins them. Only the completed label is
  indexed as `verified-offroot-lfs`, with `ownerProject`.
- The host needs Python 3.10+, `zstd`, and `/tmp` scratch for a screened file
  and bounded container expansion. The mini needs Python 3.10+, `zstd`, Git,
  Git LFS, and scratch for one compressed chunk plus one part. `--scratch`
  selects a mini filesystem. The mini receipt directory contains metadata and
  must stay private. Restore also accepts pre-chunk labels.
- Symlinks outside regenerable paths are archived as links, never followed.
  The tar entry and manifest preserve the exact target, including absolute,
  relative and dangling targets. Independent readback checks the link type and
  target, not anything the target points to.
- Deletion rechecks scope, activity, ownership and entry identity. It journals
  intent before moving the entry into private same-filesystem staging, checks
  the staged file hash or link target, and records absence from both paths.
  Sockets and FIFOs are checked by inode/type, never opened. If an owned real
  directory needs owner write/search, the tool journals its original mode,
  adds only `u+wx` through its open descriptor, and restores the mode before
  leaving it. No recursive chmod or sudo. It never changes source files or
  directories outside the approved root and never recursively removes it.

If deletion was interrupted, keep the original private receipts and the host
scratch/quarantine intact. Keep project writers stopped. Read the per-chunk
`chunks/NNNNN/delete.ndjson` and `delete-host.log` for the relative path,
operation and errno. Resume the already approved deletion using its indexed
commit, not a new ingest or a new label:

```sh
python3 scripts/devbox-offroot-archive.py resume-delete \
  --host 10.37.121.175 --slot "$ORIGINAL_HOST_SLOT" --project video-agent \
  --label vak-ci-20261220 --commit "$VERIFIED_ARCHIVE_COMMIT" \
  --out /absolute/original/vak-ci-receipts
```

`resume-delete` rechecks the index and remote manifests against the original
inventory and pins without recapturing or uploading data. It restores any
journaled directory modes left by a crash, skips completed journal entries,
retries an intact original, or verifies and finishes an already staged entry.
If the original and staging both exist, the pin changed, or both are missing
without a durable `staged` record, it stops. Do not delete or edit the journal
or run several overlapping labels against the same source.

Restore to a new local directory with the commit from `verified.json` or the
index. This checks the ref, parts, members and any regenerable manifests before
publishing regular files and archived symlinks. Restore never traverses a link
while placing members. Restored links retain their original destinations, which
may be dangling or point outside the restore directory; inspect them before use.
Restore does not recreate regenerable entries, empty source directories, or
ownership:

```sh
python3 scripts/devbox-offroot-archive.py restore \
  --host 10.37.121.175 --project video-agent --label vak-ci-20261220 \
  --commit "$VERIFIED_ARCHIVE_COMMIT" --out /absolute/fresh/vak-ci-restored
```

### Cold run evidence archive

The rules owner can opt into run-end publication through
`$RULES_SHARED/devbox-cold-archive.json`. For all projects, use
`{"version":1,"projects":[],"allProjects":true,"git":true,"evidence":true}`;
otherwise list the project slugs in `projects` and omit `allProjects`. The
runner publishes after the remote group is gone and before returning its lease.
A failed publication leaves the source in place and does not change the command
result. The controller needs Python 3.11+, Node, `zstd`, Git, Git LFS, and its
normal access to the company remotes. The runner does not enable storage or
Git policy on any repo.

| Source | Destination and reason |
| --- | --- |
| Ordinary code with a recorded company origin and base, clean replay, and byte-exact diff parity | `archive/devbox/<host>/<run-id>` in the matching repo. The tip represents the working tree; its parent represents the index when a staged patch was captured. |
| Code-bound LFS pointers | The same branch, only on already configured LFS paths and after fresh verification of the backing objects. |
| Logs, receipts, and patches that do not qualify for source replay | Private `wangsiyu.chris/devbox-archive`, branch `runs`. `<host>/<yyyy-mm>/<run-id>.tar.zst` has an adjacent SHA-256 NDJSON manifest. The sweeper stores screened opaque patches at one content-addressed LFS object per source SHA-256, linked by each run's manifest. |
| Active or referenced data; caches, inputs, worktrees, unscreened objects | Stay local; none of these are inferred safe from age or directory name. |

Slot capture records the path, SHA-256 OID, and size of committed LFS pointer
postimages instead of writing them to a patch when the bytes and mode match.
The staged index and working tree are checked independently; other changes are
still captured. Identical patches on the same host share one sealed inode in
`slot-edit-objects/`, with a named alias per run. The last verified retirement
of an alias releases that object; live aliases keep it local.

The run-end fast path writes a verified pointer and leaves the short hot window
intact. Its staged transfer is limited to 32 MiB. `devbox-bulk-archive.py`
handles slipped runs after 24 hours, including screened opaque patches. The
hourly sweep prioritizes larger payloads. A published path is immutable;
supplementary bundles for the same run use `<run-id>.parts/`. The sweep holds a
host-bound `res` lease and skips live owners, held or referenced runs, and
retained artifacts. It reads new LFS objects back into an empty cache before
appending and syncing proofs to `$RULES_SHARED/archive/index.ndjson`. An
already verified patch can use the same proof if its exact source SHA-256 and
published LFS pointer still match. It writes a host-side pointer before
removing only still-matching log/edit payloads, and journals the retirement.
Small runner control receipts remain for existing consumers.

After landing, stage the hourly LaunchAgent **from the installed kit release**:

```sh
python3 scripts/stage-devbox-archive-launchd.py --shared "$RULES_SHARED" \
  --bin "$(dirname "$(command -v node)")" --out /absolute/fresh/staged-archive.plist
plutil -lint /absolute/fresh/staged-archive.plist
```

The owner installs and bootstraps the plist in the mini's user LaunchAgents
and sets `archive/sweep.enabled` to activate it. Removing the sentinel stops
future sweeps; `launchctl bootout` unloads the job. When landing a new sweep
release, restage and reload the plist; an existing LaunchAgent remains pinned
at the old release path. Each pass drains `.219`, tiger, and `.175` in
least-free-disk order, one `res` lease per host and in parallel, then scans
quarantine and completed preflight gate reports on the mini. Source failures
leave that run in place and do not stop other pages. A complete pass without
retirement stops retrying holdbacks until the next scheduled pass, and the
pass summary on stderr names every failed stage. Runs already held by screening
whose local files keep the same size, mtime, inode, and screening-rule version
stay out of later pages; any change makes the run eligible again. After a
cycle with retirements, only candidates skipped as busy or claimed are
revisited. The sweep does not remove live landing receipts,
integration worktrees, retired checkout/Git stores, or VAK package inputs.
`node scripts/fleet-report.mjs --hours 24 --json` and the text duty status report
cold bytes, free bytes, and sample age. Cold data above 20 GiB or two consecutive
failed passes produces a `COLD ARCHIVE ALERT` in duty status; a stale or missing
sample is not zero backlog.

Restore to a fresh directory from verified journal rows:

```sh
python3 scripts/devbox-archive-restore.py --index "$RULES_SHARED/archive/index.ndjson" \
  --host 10.37.251.219 --run "$RUN_ID" --out /absolute/fresh/restore
```

Use `--root` with the root as recorded in the journal to distinguish live and
retired copies, `--name` for one member, or `--host mini` for an indexed
preflight report. Restore verifies the pinned
commit and every requested object's and member's SHA-256 and size. Git restores
emit the original staged/working patch files; any code-bound LFS bytes are in
`lfs-objects/<sha256>`. Restore never extracts over a checkout or a live run.

For volume work, `devbox-bulk-archive.py --grouped --group-gib 1` writes bounded
multi-run objects. Screening reads tar members in bounded batches without
creating per-member files on the mini. Grouped payloads stream into a private
LFS cache, and the sparse archive clone avoids checking out old archives.
The writer cache is pruned with remote verification after independent readback;
the private scratch is removed at batch exit. The shared `runs` ref is updated
without force under a short publication lock and existing patch proofs can be reused.

Bulk sweeps take one controller relay slot per host, while off-root archive
commands, quarantine, and Mini evidence take the shared relay slot. If that
slot is busy, retry after the other relay finishes. The hourly sweep drains
`.219`, tiger, and `.175` in parallel before quarantine and Mini evidence. Index
appends and cursor/metric/held-cache writes are safe under concurrency, and Git
publication is serialized on the shared `runs` ref. Payload staging and LFS
transfers within a relay are serial. `--pipelines` only affects remote metadata
and retirement fanout, not controller payload staging. The separate run-end
fast path still has its 32 MiB transfer cap. Each batch reports planning,
transport, screening, LFS upload, fresh readback and retirement times.

Slot reuse treats `.data/vak-web-runs` as browser evidence, not disposable
scratch. After the existing live-workspace and retained-input checks, it renames
an abandoned tree into `archive-quarantine/<id>/payload` on the workspace's
filesystem. The controller receipt under the primary runner root records the
prior owner when known. The hourly sweep attempts publication and verifies
LFS readback before removing quarantined files. Unrecognized, unsafe, or changed
contents remain in quarantine without holding the slot. Worktree GC will not
remove a checkout while that browser tree is still attached. Restore a verified
browser capture with `--run <quarantine-id>`; the journal records `ownerProject`
and `ownerRun` separately from that restore selector.

Each `stop` invocation emits a separate `stopId` in human and JSON output,
and stores its result in `stop-STOP_ID.json` alongside the compatible
`stop-result.json`, so later stop attempts do not hide earlier receipts.

The resource-progress scenario waits for all required stdout/stderr events
before asserting visibility during acquisition, and delays stderr to exercise
cross-stream ordering deterministically.

Before a new command starts, the runner removes older rebuildable entries only
under its leased slot worktree's `.data/`, preserving current-run paths, declared
inputs/tracked source, unexpired retained-artifact references, and data modified
within ten minutes while that worktree has a live recorded process group;
`dataCleanup: {entries, bytes, warnings}` records removals and failures warn
without failing the run. The latest run's data stays until reuse, escaping
symlinks are refused, and projects needing older data pass
`--env DEVBOX_KEEP_RUN_DATA=1`; `devbox-evict.sh` remains the disk-floor backstop.

### Control And Phase Overhead

Phase receipts now include `substeps` beneath their existing `seconds` fields.
SSH operations, controller lease wait/admission, hardware-root cache/probe,
metrics refresh, input placement, inspect, checkout, submodule updates, bundle
creation/upload, overlays and final inspections are measured separately.
Substeps are nested observations and can overlap; do not sum them into the
already partitioned phase totals. Snapshot/gate work remains outside attempts.

One initial inspection checks the main object store and all submodule stores.
Matching HEADs plus clean tracked/untracked state in every pinned tree permit
skipping checkout and submodule updates; dirty trees, overlays and different
refs use the existing save/reset/clean path. Ignored build caches survive.
The command launcher independently rechecks the 53 GiB disk guard immediately
before launch, including when the warm-source shortcut is used.

For unchanged inputs, forced verification, disk check, and atomic input-map
publication share one remote invocation. Actual seeds retain verification and
get a final combined map/disk check. Successful jobs still reverify inputs.
Host-root facts are memoized for at most 60 seconds within a task; hourly
hardware-probe freshness and stale-probe reporting are unchanged.

SSH uses batch mode and 15-second keepalives with four missed responses;
interrupted bundle/overlay uploads get one fresh connection retry on Broken
pipe or MAC errors.

Shard SSH starts are staggered by 0.5–1.5 seconds of random jitter. Before the
remote command emits its start marker, the exact `Permission denied
(gssapi-with-mic)` and `Connection closed` establishment errors may retry
three times, each after a random 2–10 seconds. Exhaustion is recorded as
`infraFailure`; it does not trigger another flaky rerun. After the start marker,
these errors never replay the command. Local mux setup errors (`mm_send_fd`,
`mux ... send fds failed`, `mux_client_request_session: session request failed`,
`Control socket connect(...)`, and `muxclient: master hello exchange failed`)
retry safe operations once immediately over `ControlMaster=no ControlPath=none`
and keep the run independent thereafter; attempt/phase receipts record
`sshMuxFallback: true` and `sshMuxFallbackCount`, while command drops continue
through recorded-result recovery without replay. Control operations reuse a task-private
`ControlMaster` with 60-second persistence; bulk transfers use a separate
socket/profile with compression disabled. Socket directories are private and
short enough for macOS, and masters are closed on task exit and upload retry.
File and directory seed uploads record `attempt.seedTransfers` even when they
fail: archive bytes, local bytes streamed into SSH, elapsed time, average MB/s,
remaining timeout and the last receiver progress. Local streamed bytes include
pipe buffering; `receiver.bytesReceived` measures remote reads. Receiver
progress separates time waiting for input from extraction work, verification
and publication, and reports its current phase. A receiver blocked on a read
retains its last progress record. Progress never extends `--queue-timeout`.
Seed uploads use the artifact transport's disabled SSH compression and preferred
AES-GCM cipher, with the normal cipher fallback retained.

Checkout and stdin uploads (bundle, patch, overlay and seed) now use independent
connections alongside command supervision, cleanup and read-only recovery;
small metadata/preparation calls and artifact collection/manifest/retained-file
fetches retain their control or bulk mux to amortize per-operation SSH setup,
with the general degraded-mux fallback still applying. No SSH identity/configuration or login files are changed.

If the box cannot confirm process cleanup, the runner reports **BLOCKED** and
retains that slot for owner recovery instead of admitting another run over
unknown processes. A failed return is also recorded. Cleanup and artifact
transfer have separate bounded grace periods after the execution timeout.
Never force-return such a slot until its remote descendants are confirmed gone.

BC-160 also persists `devbox-cleanup-pending/SLOT.json` outside the lease
directory, with the remote run UUID, run-group UUID, registered host/user and
observation time. Returning/reclaiming a lease does not erase this marker.
The next `res take`/`wait-pool` acquirer runs one bounded read-only UUID-specific
process/unit probe before admission. Later polls of a pool wait share the last
probe of that slot by any waiter for 30 seconds (`devbox-cleanup-checks/`); a
first poll and `res take` always probe. Confirmed gone clears the marker; live,
unavailable or mismatched evidence skips the slot. `res status` reports cleanup
pending without SSH. Markers never expire by time, and acquirers never signal
the prior run. The final admission recheck rejects a newly appeared marker.
The checker defaults to `~/.agents/skills/project-orchestrator/scripts/devbox-run.mjs`;
isolated candidate tests set `RES_DEVBOX_RUNNER` to the candidate script. The
owner must install the matching runner and `scripts/res/res` together.

The runner transfers source and explicit nonsecret environment only. It does
not read login files or forward an SSH agent or delegated credentials. Common
credential-file paths are rejected from the source tree, reachable Git history
and artifacts. Use a repository with complete, source-only history. Worktree
overlays also reject nested untracked repositories. Logs
mask sensitive assignment lines and explicit environment values; commands
should never deliberately emit credentials. Output redaction cannot classify
arbitrary unlabeled secrets. Authentication failures require fixing the user's
normal signed-in SSH environment outside the runner.

## Validation

Every supervised remote command (including input rebuilds and GC) receives a
fresh 0700 `TMPDIR` at `/tmp/dr-XXXXXXXX`, overriding ambient, bootstrap and
explicit TMPDIR values. The runner checks the encoded Chromium singleton socket
path against the 107-byte maximum before launching. After confirming its command
processes are gone, it removes only the directory recorded for that run, checks
the directory identity, and refuses a replaced directory or top-level symlink.
Links inside the owned directory are unlinked without following their targets.
`node scripts/test/devbox-tmpdir-scenarios.mjs` checks the length boundary,
environment precedence and cleanup guards using local fixtures.

`node scripts/test/devbox-run-scenarios.mjs` uses isolated PATH shims for SSH
and res, real local Git bundles/worktrees, and no network. It covers shard
leases, registry mapping, capabilities on new and old controllers, shared
objects, incremental transfer, mtimes, overlays, shared cache environment,
affinity, upload and disk retries, artifacts, flaky bookkeeping, signal and
timeout cleanup, interrupted acquisition recovery and leased GC.
It also covers packed donor objects for incomplete modules, bundle diagnostics,
CPU budgets, auto sizing, unit assignments/timing history and idle prewarm.
`node scripts/test/devbox-transfer-check-scenarios.mjs` focuses on batched blob
framing (including binary plists), generated-lockfile/JSON false-positive and
shape checks, clean-OID cache hits, repeated findings, incremental-base/full-
history ranges and the cached no-`cat-file` timing path.
Set `DEVBOX_TEST_CASE=credentials|packed-module|receipt|res-progress|cpu|auto|units|prewarm|bundle|ownership|baseline`
to rerun one focused case under local load.
`baseline` runs the original runner scenarios without the new performance/gate
cases, including bundle recovery and process ownership.
For a loaded mini, bounded test-only allowances are available:
`DEVBOX_TEST_TIMEOUT_MIN=3 DEVBOX_TEST_WATCHDOG_MS=240000 node
scripts/test/devbox-run-scenarios.mjs`. Default fixture budgets remain one
minute and a 90-second outer watchdog (maximum configurable watchdog 10
minutes). The explicit production-timeout and cancellation scenarios retain
their own short deadlines. Report a normal-budget failure and rerun its named
case alone before using longer startup allowances.

For isolated tests, `RES_DIR` selects registry/state and `RES_COMMAND` selects
the controller. Production defaults to the shared public entry; do not use a
private controller against live state.


### Recover dead heavy holders

`DEVBOX_HEAVY_STALE_RECLAIM=0` is the safe default; set it to `1` in the owner-managed `machine.conf` to enable heavy-pool FIFO recovery. The runner confirms that a locally dead holder's hold is strictly older than 15 minutes, probes the named slot's remote worktrees for live cwd/argument matches, and reuses the read-only reconnect check for a recorded run group. Unknown or running work retains the lease. Locally recorded run identity is stored under `devbox-run-holds/<slot>.json`; a hold marked as requiring remote cleanup cannot be recovered without matching run evidence.

The runner publishes `devbox-stale-confirmations/<slot>.json` with a 60-second expiry and the exact hold-info digest; the SSH-free controller rechecks local death, age, digest and FIFO before reclaiming. New holders invalidate old evidence; holder identity uses exact `by`, PID, host, start and slot, never the task name (different live runs can share `--task`). No new configuration is required for existing waiters. Explicit orchestrator recovery uses:

```sh
node scripts/devbox-run.mjs release-dead --slot devbox-cn-1
```

This command prints the dead local PID, hold age threshold and confirmed zero remote processes before returning the matching lease. It works independently of the automatic switch and retains the hold on any uncertainty or SSH failure.

The session-health lease sweep makes the same read-only check for dead holders
older than 15 minutes, including leases marked as requiring remote cleanup. It
never signals remote work: if processes or containers are left, only `stop` can finish
the cleanup. Leases it cannot confirm are reported to the owner after a day.

### Declare files and directories by their input hash

```sh
node scripts/devbox-run.mjs input-hash ./assets
node scripts/devbox-run.mjs input-hash ./assets.tar
```

The command prints JSON containing `hash` (SHA-256), `bytes` and `kind` (`file` or `directory`), using the same fingerprint function as seed verification. A directory hashes sorted relative UTF-8 file names, lengths and contents; a file hashes its bytes. Only public task inputs consisting of regular files/directories are accepted.

File seeds are stored once per host at `inputs/.archive-cache/<archive-byte-SHA256>`.
The runner hashes the actual input bytes and checks remote presence/content
before uploading. Input names, run IDs, commands and gate identities do not
change this physical cache key. Directory inputs retain their tree fingerprint
and named storage. A corrupt file-cache entry is replaced atomically with a
verified staged file. Workers on the same mini serialize uploads by host/archive
using the existing PID-owned state lock, and recheck the hash after waiting.
Cache files are mode `0444`. State-lock waits honor cancellation and recover
crashed local holders. Before receiving a new file seed, host cache maintenance
removes runner-owned staging directories older than 24 hours only when their
upload owner is dead (legacy directories without markers use UID plus age).
The cache targets 20 GiB and 128 files, expires unreferenced files after seven
days, and removes at most 16 entries per pass. Files younger than 24 hours and
seeds referenced by live, preparing or unknown `runs/*/inputs.json` are protected;
malformed reference evidence disables file eviction. A host file lock serializes
maintenance with hash verification, which refreshes cache age. Completed inputs
survive slot reuse and can be shared by later gates until safely evicted.

The simplest stable-archive declaration uses `hash=<archive-byte-sha>` for every
gate, with gate-specific helper inputs sent separately. If a caller needs a
distinct probe identity in `hash`, it can declare
`name=package,hash=<probe-sha>,archiveHash=<archive-byte-sha>,rebuildable=yes,cost=60s,size=2,seed=./stable-source.tar`.
The runner verifies file bytes against `archiveHash`; the logical input-index
key retains both identities. `archiveHash` requires a seed. Declaring it does not convert a changing
probe archive into a stable source archive: the producer must supply the stable
source-only archive bytes and send varying probe helpers/manifests separately.
Use the checksum of the bytes actually supplied, including any stable export
step; a source-package provenance checksum is not interchangeable with the
checksum of a different prepared archive. Normal transfer gates still apply.

Placement uses verified cached inputs and estimated transfer time to minimize
completion time, including waits for busy cached hosts. Fresh upload samples are
stored in `devbox-upload-rates.json` for this mini/host pair. Estimates use the
median of up to five successful samples from the last 15 minutes; failed probes
and failed transfers do not overwrite the rate. Cold upload estimates use the
size of the tar sent on the wire, including 25% rate margin and 15 seconds of
setup, with declared rebuild cost as a placement floor. A host whose estimate
exceeds the remaining queue/input budget is refused before the archive upload.
When every eligible slot fails the estimate, preparation exits 75 with
`upload estimate exceeds budget on all eligible hosts`. After a measured refusal,
that host is not retried. A cold, unmeasured alternate can still be probed if it
can be admitted immediately, but the runner does not spend the rest of the budget
queuing when only unmeasured alternatives remain. Suitable cached or measured
hosts can still be waited for within budget. A failed bounded probe can be retried
once per host; exhaustion also exits 75.
For a file or directory seed with a packed archive of at least 32 MiB, a cache
miss without a rate sample from the last 15 minutes triggers a 16 MiB upload
probe after admission. The probe is bounded by 45 seconds and the remaining
input budget; its scratch data is cleaned before proceeding. Probe progress and
host reselection never renew the overall queue/input deadline. During the
upload, after at least 20 seconds and 10% of the wire bytes, the runner uses the
better of the cumulative and recent receiver rates. An overrun must persist
across progress reports at the raw rate, without the preflight margin. A pause
alone is not a refusal unless it eats the remaining slack. If an abort races
publish, hash readback is capped at 120 seconds and by the remaining input budget.
A budget refusal does not override a hard failure on another slot. Measured
refusals report archive size, measured rate, estimated seconds and remaining
budget: prewarm the archive or size `--queue-timeout` for the full archive at the
measured rate plus other preparation time.

Built-package self-checks can opt into `--queue-timeout auto`. After preparing
and measuring the exact seed tar files, the runner prints and records the computed
budget. It uses the slowest fresh upload rate among compatible registered hosts,
with 2 MB/s for hosts without a valid sample from the last 15 minutes. Unique
archives contribute one upload estimate each, including the existing 25% margin
and 15-second setup; declared rebuild costs remain a floor. The total receives
50% additional headroom and five minutes for admission, source transfer and other
preparation, rounded up to whole minutes with a 20-minute minimum. A 1.05 GiB
archive at 2 MB/s receives 23 minutes; a small archive receives 20. Budgets above
the runner's 120-minute limit fail before any lease, with a prewarm suggestion.
Numeric budgets and the default remain as documented above. Verified hash-based
archive reuse still applies, so unchanged self-check inputs avoid repeated uploads
without taking a separate prewarm lease. `preparationBudget` in `summary.json`
records the size, planning rate, estimate and headroom alongside `queueTimeoutMin`.

To inspect a link and local disk explicitly, use
`node scripts/devbox-run.mjs probe-upload --host <registered-host> --out <new-task-directory> --reason '<why this host>' [--mib 16..64]`.
This claims registered light capacity, measures disk write/fsync and upload
throughput with the seed SSH profile, verifies bytes/hash, then removes only its
UUID-owned scratch directory with a guarded `${probe_dir:?}` deletion and returns
its lease. `probe.json` records measurements, completion time, cleanup and return.
No registry/config override is needed. Large transfers can still vary from a
small-file sample; the next actual seed transfer refreshes the measured rate.

For an archive, declare the archive **file**, using the SHA-256 of its bytes, with no `path` field. For example, supply `--input name=assets,hash=<sha256>,rebuildable=yes,cost=30s,size=1,seed=./assets.tar`. The runner's `DEVBOX_INPUTS_FILE` is a JSON map from input names to remote paths. Read `assets` from that map and extract the archive inside the task:

```sh
archive=$(node -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.env.DEVBOX_INPUTS_FILE,"utf8")).assets)')
mkdir -p task-assets
tar -xf "$archive" -C task-assets
```

### Split input cache filesystem

For a host registered with `root=/srv/devbox-run inputs-mount=/data00`, keep
worktrees, Git stores, control directories and shared build caches on the runner
root. Bind a runner-owned directory on `/data00` at `/srv/devbox-run/inputs`.
The bind preserves existing input maps and content-addressed cache paths, while
the explicit registry tag makes both filesystems part of admission. An absent,
misdirected or symlinked mount closes admission and input-cache writes rather
than silently filling the runner disk.

Rollout order:

1. Land and activate the runner, `res`, sampler and fleet report together. Verify
   there are no old controllers that may accept a claim without the second disk
   check. Keep the registry tag off until the mount is ready.
2. Confirm space for the complete scoped cache **plus** the employee reserve on
   the destination. Pre-copy into a fresh runner-owned directory on the other
   filesystem, preserving permissions, links, sparse files and timestamps.
   Verify the staged copy outside the drain; do not use space belonging to
   another project. Leave the source intact.
3. Pause new admission with `res cap set devbox-host-<host> policy=never`
   (dated expiry and lift condition required). Wait for all existing leases and
   remote cleanup to finish; do not stop another holder. Sync the final delta
   and verify before changing the mountpoint. Rename the original cache to an
   adjacent rollback directory, create the empty mountpoint, and bind the staged
   copy. Record the exact original path and verify `findmnt` and `df -h` for both
   the runner and input paths. Configure the bind to survive reboot if the host
   uses persistent mounts.
4. Add the registry tag, refresh both measurements, and verify fleet output.
   Lift the cap, then run these non-acquiring placement checks and inspect the
   target host's verdict (other hosts may also be listed):

   ```sh
   res place-devboxes devbox-cn node --project project-orchestrator --disk-gib 60
   res place-devboxes devbox-cn chromium --profile browser-cold \
     --project project-orchestrator --disk-gib 60
   ```

   Reapply the cap on a layout/identity failure and roll back before reopening.
   Before admitting any writers, rollback is unmount, remove the new empty
   mountpoint, restore the adjacent original, remove the tag and refresh probes.
   If writers have already used the new mount, preserve those changes and verify
   a reverse sync while drained before restoring the old layout. Retire the
   rollback copy only after the new mount and data have been verified.

## Disk-floor eviction (standing rule, user 2026-11-19)

When a devbox refuses admission with `reason=disk`, the rules owner may run
`scripts/devbox-evict.sh USER@HOST RUNNER_ROOT [TARGET_FREE_GIB]` without a card. It deletes only
tool-created, rebuildable test-run data: `.data` directories inside runner slot worktrees
(`wt/<project>/id-*/devbox-cn-*/.data`), least recently used first, and stops when free space
reaches the target (default 73 GiB: the 53 GiB floor plus 20 GiB so runs can be admitted again).

It never touches anything else: no checkouts, sources, warm build trees, shared caches or
toolchains, retained artifacts, user files, or anything outside the runner root. It refuses to run
while any slot on the host is held, and skips a directory when a process has its working directory
in that slot, when it is a symlink, or when anything in it changed in the last 30 minutes. Every
deletion is appended to `_shared/reports/devbox-evictions/evictions.tsv` (time, host, path, size,
free before and after). Deleting any other existing data still needs the user's card. Project
orchestrators do not run it; they report `reason=disk` denials to the rules owner.

## Opt-In On-Demand Tree Roots (2026-11-19)

Rows are leases, not preallocated directories. Checkout already creates trees
lazily; opening more rows does not prewarm or consume disk. These runner-only
per-IP `machine.conf` settings require no `scripts/res/res` change:

| Setting (append `.HOST_IP`) | Default | Purpose |
| --- | --- | --- |
| `DEVBOX_TREE_PLACEMENT` | `0` | Enable placement, inventory/affinity and whole-tree owner eviction |
| `DEVBOX_EXTRA_ROOTS` | empty | Comma-separated absolute roots; no symlinks, overlap or private-state paths |
| `DEVBOX_TREE_PRIMARY_FLOOR_GIB` | `53` | Primary floor, never below the existing 53 GiB guard |
| `DEVBOX_TREE_SECONDARY_FLOOR_GIB` | `20` | Floor for every secondary root |
| `DEVBOX_TREE_RESERVE_GIB` | `20` | Required new-tree surplus and live new-tree reserve |
| `DEVBOX_TREE_COLD_DAYS` | `3` | Owner eviction age; explicit runner `gc --days` keeps its meaning |

Primary owns `repos/`, `shared/`, `store-index/`, `inputs/` and `runs/`.
Secondary roots own only `wt/<project>/id-<repository>/<slot>/`. Existing trees
never move or rescore; foreign/partial trees fail closed. New-tree score is
`max(0, freeGiB - floorGiB - liveNewTreeReservations) * (1 - diskBusyFraction)`.
A root needs at least the configured reserve above its floor/reservations.
Roots sharing a filesystem use the largest configured floor and the combined
new-tree reservations for that filesystem; directory aliases do not add capacity.
Device busy time comes from two `/sys/dev/block/MAJOR:MINOR/stat` reads about
one second apart; partitions use their parent disk. If any device is unknown,
all roots use space alone. This is observed busy time, not benchmark IOPS or
the controller's host I/O admission gate.

`PRIMARY/wt-map.json` version 1 records each slot/project/store's root, last use
and new-tree reserve. Repository and global map locks protect atomic, fsynced
replacement. Reserves count matching held public lease-info digests. Normal
cleanup clears the exact owner's reserve before returning its lease; replaced
owners retire when observed. A stale hold inventory cannot omit a newly published
reserve: missing/unknown evidence remains conservative for up to four hours
(the maximum preparation plus command budget), or while a matching hold is
known live. Failed reserve cleanup warns and may bias placement until expiry
or slot reuse. Keep existing secondary roots registered while placement is on.
Attempts, phase receipts and tree metadata record `treeRoot`, `treeState`
(`warm` or `cold-new`) and score inputs. Warm reuse emits no score sample.
Inspection/launch guard primary and selected-root floors, including clean-ref
reuse. Legacy non-identity stores remain on the old primary-root path.
Dead-holder path discovery also covers every registered root, not just the
primary tree for the most recently recorded project.

A cheap read-only inventory before acquisition ranks free slots: matching
project/store, newest first; empty slots; then foreign trees, oldest first.
The runner sends one soft `--prefer-slot` hint to `wait-pool`, within an
explicit/verified preferred host when present. Caller slot preferences win.
FIFO, capabilities, quarantine, spare-core ranking and the affinity window
stay in `res`. A changed host or occupied hint can fall back without this
host-local order. Old controllers record `applied: false`; no forced take is
introduced for these hints.

Opt-in `devbox-evict.sh` delegates to `devbox-evict.mjs`: inventory covers all
registered roots, each candidate takes a public maintenance lease, and remote
locks protect deletion rechecks. Cold trees expire after the configured age;
below-floor roots reclaim whole trees LRU. An initially pressured primary may
refill to the existing target (default 73 GiB). Held/unregistered slots, dirty
trees, private state, symlinks, foreign Git repositories and live/unknown
processes survive. Path, allocated size and before/after space go to the existing
eviction TSV. A matching controller with `retain-remote` protects the lease
before deletion; unknown SSH completion retains it for owner recovery instead
of risking stale reclaim over a still-running deletion. Return failure is fatal.
Disabled config retains the original
`.data`-only SSH command exactly. Normal leased GC also covers secondary roots,
but keeps its explicit age rule. Whole-tree eviction excludes legacy stores.

For separately approved cache-only maintenance, `scripts/lib/devbox_path_in_use.py`
provides `path_in_use(paths)` for the in-use check under the exclusive host lease
and the cache producer's lock. It blocks on a readable reference or an unreadable
owned process, except identifiable SSH/PAM session helpers with no readable
reference. Unreadable foreign processes alone do not block. The caller still owns
path, age, fingerprint and cache-rebuild eligibility checks and must recheck just
before removal.

Dynamic hosts allocate `devbox-cn-<label>-<n>` IDs as needed, reusing the lowest
free ordinal while retaining held IDs, pending cleanup receipts and cataloged
worktrees. There is no numbered slot count or separate light/heavy cap. Both
`wait-pool devbox-cn` and `wait-pool devbox-cn-light` use the same host gates and
reservations, with defaults HEAVY=3 cores/4 GiB/20 disk GiB and LIGHT=1 core/2
GiB/2 disk GiB. `--cores`, `--mem-gib` and disk flags override the claim weights.
Compiler parallelism for a dynamic lease uses its declared CPU reservation.
Automatic planning queries `res pool-capacity POOL` so configured weights,
reservations and host gates also govern its available claim count.
`DEVBOX_MAX_CLAIMS[.<host>]=0` derives a safety ceiling from hardware cores divided
by the minimum configured CPU weight; a positive integer overrides that ceiling.
`DEVBOX_MAX_BYPASS[.<host>]=3` bounds successful smaller admissions ahead of a
compatible larger FIFO head blocked by load, memory or disk. A placement-bound
head protects eligible host capacity across ordinals, while input validation
still applies to its allowed IDs. A fitting older head
always runs first; after the bypass budget, the host drains for it. The committed
bypass count survives waiter heartbeat/retry publication in `pool-bypasses/`. Other hosts
and disjoint capability requirements remain available.

### Protect a cold browser case

For VAK, run the cold browser case **with its export prerequisite** as one
`devbox-run` command. Add `--profile browser-cold --shards 1` before `--` in
that job's runner arguments, keep its original timeouts, and omit `--workers`.
Leave the rest of the gate on ordinary weighted admission. Do not apply this
profile to the entire parallel gate or retry an unprotected run on admission
failure.

The profile takes a new lease on an enrolled host (no numbered-slot or parent
lease fallback). Direct `res` clients can use `res wait-pool devbox-cn --profile
browser-cold` with the usual holder, project, purpose, PID and timeout options.
The selected host must have no other managed leases or unresolved remote cleanup
and a measured sample less than 90 seconds old. Admission uses the higher of
1-minute load and the ordinary 5-minute/charged CPU basis, plus the declared
CPU cost, against the lower of the configured limit and half the logical cores.
The usual memory and disk floors still apply. I/O PSI `some` (10s and 60s) must
be at most 5%, and `full` (10s) at most 1%; lower configured limits still apply.
Missing metrics or pressure means wait, not a weaker gate.

The queued request drains at most one compatible host; other hosts remain
available. Its lease excludes **all** other `res` claims on that host, including
light, batch and maintenance claims, until return (or verified cleanup of a
stale/retained runner). Protection spans preparation, execution and cleanup.
`summary.json` records `profile`, and `res` records `browser-cold` admission and
completion events. This is admission isolation, not OS CPU or disk QoS: it
cannot fence unmanaged host processes or other users of shared storage. Enable
it in VAK after the shared admission controllers have upgraded; old controllers
do not honor the exclusive profile.

**VAK rollout (in `video-agent-kit`).** Both scheduled drivers under
`_shared/nightly/vak-ppe-release` and `_shared/nightly/vak-web` delegate lease
acquisition to the pinned VAK gate tooling. In `scripts/gates/web-regression.mjs`,
where `regression()` builds the devbox argv (also used by `web-release.mjs`),
replace `--task W515-web-regression` and insert the priority flags before the
runner's `--` for scheduled invocations only:

- PPE release: `--project video-agent --task vak-ppe-release --priority high --for release:video-agent`
- Nightly regression: `--project video-agent --task vak-web-nightly --priority high --for nightly:video-agent`

Pass the flags to every attempt, including the light fallback. An explicit
opt-in on the VAK gate CLI (e.g. `--devbox-priority`, enabled by the two
scheduled `gate-command` templates once the pinned gate tooling parses it)
keeps manual and implementation-worker gates normal. Roll out the updated kit
runner and controller before enabling the opt-in. No live templates are changed
by the kit patch.

<a id="vak-nightly-triage"></a>

**Duty-board triage.** After reviewing a VAK nightly run, the project owner
can write `triage.json` next to that run's `report.json` under
`$RULES_SHARED/nightly/vak-web/runs/<run-id>/`. Leave `report.json` unchanged.
For example:

```json
{"jobs":["services/agent/test/example.test.ts","missing:5"],"verdict":"fixed","ref":"1a2b3c4 / W1234","by":"video-agent","at":"2026-12-18T18:00:00Z"}
```

List the exact `rows[].job` IDs for the non-`PASS` rows you handled. For jobs
with no row, use one `missing:<n>` entry, where `n` is the planned suite count
minus the number of reported rows. The board takes the plan count from
`summary.suites.expected` or the run's final `gate-output-N/result.json` when
there is no usable summary. Use `fixed` for a fix or `accepted` for an explicitly
accepted outcome; include a commit/task reference, the owning project, and an
ISO timestamp with timezone. Once every failed or missing job is covered, the
board shows `已处理（fixed/accepted, ref）` without a nightly health warning;
partial coverage leaves the warning and lists the uncovered jobs. The board
retains the original pass count, and the marker does not carry forward to a
newer run.

Owner migration (never performed automatically by the runner):

```sh
node scripts/devbox-host-migrate.mjs --registry "$RES_DIR/resources.tsv"
node scripts/devbox-host-migrate.mjs --registry "$RES_DIR/resources.tsv" --apply
node scripts/devbox-host-migrate.mjs --registry "$RES_DIR/resources.tsv" --rollback
```

The first command prints a unified diff only. Apply creates an exclusive
`resources.tsv.pre-dynamic` backup, combines named old notes into host notes,
preserves original notes and writes the registry with temp-file + rename. A
host's caps/prefer tags are unioned; contradictory target, root or policy requires
owner reconciliation before migration. Legacy IDs are retained in `aliases=`.
Install the compatible allocator/runner first, then migrate registry rows; old
held IDs need no restart. Rollback restores all numbered rows and adds
`leases-only` host rows that resolve dynamic IDs without admitting new dynamic
work. Keep compatible code and those resolver rows while any dynamic holds,
cleanup receipts, or retained artifacts remain. Once retired, the owner may
restore the exact registry backup and prior code. Adding a new host requires
one host row and a normal runner hardware/metrics refresh. Never precreate
slot trees. `devbox-slot-rows.mjs` remains a legacy-only proposal tool.

Controller disk admission/reservations still refer to primary free space.
Secondary space cannot override a primary-disk denial; removing that conservative
limit needs a reviewed per-device controller contract, not a runner bypass.
The owner must retain a rollout plan with exact publish, drain, validation and
rollback commands before enabling these settings.

Artifact retirement resolves and tracks the exact newly acquired lease ID through the central resolver. Artifact readback queries `res reserved-disk ID`, using the allocator's persistent dynamic ownership and legacy expiry rules.
