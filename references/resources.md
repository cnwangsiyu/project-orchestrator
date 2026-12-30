# Machine Resources on the Mini

One design owned by the routing/global-rules orchestrator: collect every five minutes, review at 03:07, and run
separately coordinated cleanup at 04:30 local time. The two new launchd files are **templates only**, cleanup is
**dry by default**, and installation/apply require review. The owner installed these agents on 2026-11-13 (see Installed State below).
No sampler/review command runs a model, signals a process,
probes a device, changes a lease or reads authentication storage.

## Contents

- [Sampling](#sampling)
- [Heavy lock contract](#heavy-lock-contract)
- [Res ownership](#res-ownership)
- [Shared-device app ownership](#shared-device-app-ownership)
- [Cache scope](#cache-scope)
- [Route log rotation](#route-log-rotation)
- [Ownership and task state](#ownership-and-task-state)
- [Live idle hints](#live-idle-hints)
- [Review and retention](#review-and-retention)
- [Cleanup](#cleanup)
- [Privacy and installation](#privacy-and-installation)
- [Installed state](#installed-state)
- [Resident workers and monitoring delivery](#resident-workers-and-monitoring-delivery)
- [Build and cache execution](#build-and-cache-execution)

## Sampling

`node scripts/resource-sample.mjs --read-only --json` prints one JSON record without writing anything. Normal mode
appends to `~/.claude/orchestrator/_shared/resource-log.jsonl`. Exit 0 means all primary host metrics were collected;
exit 2 means incomplete/blocked, with still-useful partial JSON. `processComplete`, `attributionComplete` and lease
completeness are separate: an empty denied process list is UNKNOWN, not zero builds. JSON `failedProbes` and `errors`
identify denied, timed-out and malformed probes without storing their raw diagnostics; stderr reports their names.
Project ledgers are read up to 16 MiB. A route log up to 64 MiB is read whole, with its [older
segments](#route-log-rotation); of a larger one only the last 2 MiB. `routeHistory` gives the start of the rows read and
whether they are the whole history. `attributionComplete` also needs `cleanupUsesRouteHistory` in `resource-policy.json`.
It is off until the rules owner decides, so guarded cleanup and idle hints stay off.

`resource-review.mjs` divides CPU between tasks, then Claude sessions, the hubs and named software (in brackets), with
the attribution of `lib/cpu-use.mjs`. Samples keep each process's exited-children total (`reapedCpuSeconds`), Claude
sessions (`session`) and the machine's busy time (`cpuTicks`); `cpuAttribution` says which of them could be read.
Busy time that no process explains is `[kernel, or exited unseen]`; `(unknown)` is a process with no known owner.

- Time (UTC ISO + epoch ms), machine/core identity, 1/5/15-minute load, interval CPU user/system/idle.
- Physical RAM, available estimate/basis, free+inactive+speculative page headroom, `memory_pressure -Q` free percentage,
  swap allocation and VM counters. `warning`/`critical` are free-percentage heuristics (<20%/<10%), not OS event states.
- Free space on HOME's data volume, not the sealed OS volume. Disk cleanup threshold is **1 TB decimal**, not 1 TiB.
- All process PID/PPID/start/identity, cumulative CPU seconds, snapshot CPU %, RSS, state, safe executable name, cwd,
  kind and project/task owner; top 20 CPU/RSS identities. Cumulative CPU deltas, not lifetime ps %, drive the review.
- xcodebuild, Gradle client, native compiler/CMake/Ninja, Node test, worker, daemon, Chrome/headless, simulator and
  device-tool counts. Independent package roots exclude nested compiler children; counts are processes, not build jobs.
- Read-only resource registry and lock metadata show held device/slot holder, project/task, PID/host, epoch start and
  local STALE observations. The sampler includes a pure parser for captured `res status` output (`collect({statusText})`);
  live `res status` is deliberately not invoked because it writes temporary files. No simctl/devicectl/USB probe is run.
  Simulator services do not prove booted/unused simulators; device processes/leases do not measure device utilisation.
- Authoritative `res heavy-check` state, exit code, load1m, **limit**, **lanes_held**, memorystatus available memory,
  page headroom and swap diagnostics. Exact contract fields are persisted alongside compatible loadGate/lanesHeld aliases.
  Exit **5** is a valid OVERLOADED reading, not a probe failure. Exit 1/timeout/malformed output is UNKNOWN, never OK.
- Hub TCP listener liveness for **47321-47324** in every sample: LISTENING/NOT_LISTENING/UNKNOWN per port and listener
  PIDs. Narrow `lsof` LISTEN output only; no HTTP/WebSocket request, session injection, auth or restart. Listener presence
  is not application health. A failed/denied probe is not an outage; clean exit 1 with no matches is absence.
- Optional `ccache -s` cumulative hits/misses/direct/preprocessed hits and cacheable-call hit rate. It observes the shared
  `~/.vesdk-dev/ccache`, not unrelated default caches. Query environment disables config/log output; no config, cache-size,
  counter reset or compiler setting is changed. Storage-only output from an unused cache means available, rate UNKNOWN.
- Chrome GUI/headless counts and running/not-observed state. CPU history flags **suspected** hangs; responsiveness is unknown.

The probes all start concurrently with **independent** deadlines: 1.75 seconds each, CPU **4 seconds** to accommodate
`top -l 2 -s 1`. The CPU probe cannot consume another probe's budget; timers also bound injected/stalled probes and
abort timed-out children. JSON `probeTimeouts` records budgets. No sudo. Metadata reads are bounded (2 MiB per
ledger/route file); oversized route history marks ownership unverified instead of performing an expensive scan.
Installation acceptance requires a **complete** host run within the independent deadlines, including at load ~20
(up to ~4s for CPU, not a <2s total requirement); a fast blocked run
does not establish full-probe performance. No fallback circumvents sandbox process restrictions.

The earlier reports of blocked process, CPU, swap and memorystatus probes were **worker-sandbox restrictions**, not
host limitations. The orchestrator must run **one unsandboxed read-only sample** from the durable reviewed checkout
before installing either resource agent: `node "$SKILL/scripts/resource-sample.mjs" --read-only --json`. Verify
`complete:true`, no required `failedProbes`, useful process/ownership coverage and full-probe timing within ~4 seconds.
Missing/unavailable/storage-only ccache counters stay optional UNKNOWN in `ccache`; they do not fail a sample or cause exit 2.
If the host sample fails, diagnose its named probes and retain partial UNKNOWN data; do not install or weaken gates.

The sampler's diagnostic memory estimate prefers `kern.memorystatus_level * RAM`, with a page estimate fallback.
That fallback is **not** admission evidence. The installed shared `res heavy-check` is the authority: it falls back to
pages only when the sysctl is explicitly missing, not denied or erroneous. Rounded printed readings at exactly 12/20/16
can have either verdict; retain the controller's state, do not recompute from rounded decimals. No second semaphore.

**Gate change approved 2026-11-13 (option A):** **limit = 12 + 8 * lanes held by others, capped at 20**;
entry requires load1m <= limit and available memory >=16 GiB. STALE and the caller's own verified
locks do not count; two other lanes leave no capacity in v1.2. v1.3 can admit a third only at its strict 8/32 gate.
Unknown lane/PID identity is UNKNOWN, never permission for 20.
The contract's **T88 live v1.2** addendum reports rollout on 2026-11-13. The parser captures `limit`/`lanes_held`
from Darwin/Linux output, while old fixed-12 samples remain explicitly legacy (`limit:12`, `lanes_held:null`, never
an invented zero-lane count). Overload analysis uses each sample's limit and controller verdict, not a fixed 12;
periods with different limits/lane counts are kept separate. The review also accepts historical camelCase-only samples.
The review compares approved entry
readings per observed waiter PID (or an observer with no own locks) with the recorded controller context; different
caller lane counts are not proof of a rollout mismatch. Verified mismatches go to its owner, never a gate bypass.
Preserve the exact controller verdict at rounded bounds when contexts match; alternate-context readings are estimates.

## Choosing the execution host

### Simulator boot costs

Both Darwin controllers use `scripts/res/simulator-costs.json`. These are
reservations for admission, not estimates of peak runnable-process count.
For legacy runs, memory and disk keep the task's declared weights throughout.

Private Mini2 simulator leases (`--isolated-simulators`) use the cold CPU
price as a weighted charge, with 8 GiB memory and 16 GiB disk floors until
verified cleanup. They do not require an empty host. The table below describes
the local and legacy/shared-set policy; the Mini2 shared-set host lock persists
through cleanup even after the warm CPU price expires.

| Phase | CPU reservation | Duration / exit condition | Test readiness |
| --- | --- | --- | --- |
| Cold create/prewarm | Exclusive host; admission charge of 8 cores, bounded by host size | At least 180 s, then matching successful boot/quiet receipt with load1 < 4; no automatic time expiry | Ensure records success only after verified shutdown and quiet host |
| Retained warm boot | Exclusive host; admission charge of 8 cores, bounded by host size | 300 s from execution phase start, then declared cores | Tests start after 180 s; lease remains priced through 300 s |
| Already built tests after warm window | Declared cores | Normal lease lifetime and measured headroom | Same retained UDID |
| Compile only (`--sim-boot none`) | Declared cores | Normal lease lifetime | No simulator boot |

An empty Mini2 admits a boot when a sample at most 300 s old shows one-minute
load below the same limit of 4 that settles a boot. The idle host's own load is
then not added to the 8-core charge. At 4 or more, or without that proof, the
charge is added to the measured load as for any other claim. Requests without a
boot, `--sim-boot none` included, always use the measured load. The main mini
uses its short CPU idle window and has no such rule.

Every caller states its boot: `--sim-boot none|warm|cold` on `mini2-run.mjs`,
`res wait-build`, `res wait-lane`, `res wait-pool mini2`, `res place` and
`res claim-any`, or `HEAVY_BUILD_SIM_BOOT=none|warm|cold` for `heavy-build.sh`,
which passes it to whichever mini it gets. Use `cold` when the run creates its
simulator, `warm` when it boots an existing one. `res place` prices the boot
as the claim does. Without a setting the request means `none`, also with
`--need xcode-ios-sim-compile`.

A mini2 run that said `none`, or asked for that capability and said nothing,
cannot boot: the runner's PATH `xcrun` and
`xcodebuild` refuse `simctl boot`, `simctl bootstatus -b` and simulator tests
with exit 64, the run fails, and the wrapper prints the setting to add. An
absolute `/usr/bin/xcrun` bypasses that check, and the supervisor does not
count simulators for such a run. The main mini has no such check: an undeclared
boot there runs beside other work and is neither stopped nor reported.

A script that creates its own simulator on the main mini builds first under an
ordinary lease, then claims the simulator phase separately:

```sh
lane=$(res wait-lane --by "$holder" --project "$project" --task "$task" --for "simulator tests" \
  --pid "$$" --profile medium --sim-boot cold --timeout 60 | sed -n 's/^lane=//p')
generation=$(res holder "$lane" | jq -r .generation)
res sim-boot-start "$lane" --by "$holder" --generation "$generation"
# simctl create, boot, bootstatus -b, tests, shutdown, delete
res return "$lane" --by "$holder"
```

A cold boot has no time limit: every other claim on the main mini waits or is
refused with `simulator-boot-exclusive` until the lease returns, which also
happens when a dead holder is reaped. A warm boot that never sends
`sim-boot-start` blocks in the same way. The refusal names the lease and the
missing step. To release the host before a long test phase, wait until at least
180 s after the start and one-minute load below 4, then send the receipt
(`runId` equals `generation` on the main mini; `load1` is the measured value):

```sh
load1=$(sysctl -n vm.loadavg | awk '{print $2}')
jq -n --arg id "$generation" --argjson load1 "$load1" \
  '{generation:$id, runId:$id, settled:true, bootStatusExit:0, load1:$load1}' > "$out/boot-receipt.json"
res sim-boot-complete "$lane" --by "$holder" --generation "$generation" --receipt "$out/boot-receipt.json"
```

An unstarted simulator phase retains the host reservation. New boot admission
requires an empty host. Warm expiry permits ordinary compute against measured
headroom; a new simulator boot still waits for the host to empty. The owner
alert timer ignores the priced phase and 30 s grace, then requires 30 continuous
seconds above 2× declared CPU. CPU telemetry remains visible during boot.

Measured 2026-12-08 on the 10-core Mini2: VAK W1446 run `ceb249e8`, two-core
lease, one retained device, build first and fixed 180 s settle, 59 samples at
5 s. Load5 at +1/+2/+3 min was 36.2/33.1/27.4; load1 returned below 4 at
294.44 s. All 12 scenarios passed; the test-phase load1/load5 peak was 13.4/8.1
(old combined build/boot flow 251/88). Host `mds_stores` peaked at 267.8% CPU,
about 2.7 cores. Earlier cold creation peaked at load1/load5 190.8/72.8 and did
not prove a finite quiet settle time. Cold therefore remains exclusive until
verified quiet completion. Source: video-agent task
`W1446-ios-host-gate-one-simulator/report.md`; VAK retained/serial-lock commit
`040d57e6b`. These measurements do not justify treating boot as a two-core job.

The owned `kit-sim-probe` on macOS 27.2.1 / Xcode 27.1 / iOS 27.1 compared the
same warm device before and after moving only its custom set to a `.noindex`
path. Peak load1/load5 was 117.5/53.6 before and 71.1/38.9 after. Host
`mds_stores` appeared in the top 15 for two 5 s samples before (peak 1.5%) and
one after (peak 0.3%); this blank device supplied little measurable Spotlight
work in either 300 s window. Unequal starting load confounds the load comparison,
so no causal whole-host speedup or VAK indexing fraction is claimed.

A separate positive control proved exclusion: an owned text file was indexed
before the folder was renamed `.noindex`; its result disappeared after rename,
new content stayed unindexed, and an outside control indexed. Cleanup verified
all owned probe devices/folders absent, within a total lease budget below
15 minutes. Evidence: rules task `R-mini2-sim-lease-cost/spotlight-comparison.json`
and `noindex-positive-control.json`. The retained helper now creates only its
own per-project device sets under `KitSimulators.noindex` and selects them with
`simctl --set`; it never moves the default device set or another project's
device.

Apple [QA1497](https://developer.apple.com/library/archive/qa/qa1497/_index.html)
documents `.noindex` names, while warning that exclusions can change. Installed
`simctl` help documents custom `--set`, `create` and `bootstatus -d`.
`mdutil(1)` documents volume controls, so it was not used for a directory.
The current macOS positive control supplies the recursive/existing-index proof.
No supported wallpaper/poster/widget disable switch or migration-warning repair
was established; no guest service/defaults change was made. Bootstatus exit and
host readiness are checked separately from warning text. See the retained
workflow in [mini2-runner.md](../docs/mini2-runner.md#simulator-boot-pricing-and-retained-devices).

For compute briefs, ask `res place` (or use `claim-any`) instead of naming a machine; name a machine only with a stated reason.

```sh
res place --need xcode-ios-device-compile-unsigned --profile heavy
res place --need node,docker --os linux --arch x86_64 --project tools --cores 2 --mem-gib 4 --disk-gib 8 --json
res claim-any --need cmake-native --profile light --by "$holder" --project "$project" --task "$task" --for "$purpose" --pid "$$" --timeout 10
```

The first two commands read the registry, cached link/tool facts and measured
headroom. A candidate can admit now (wait 0), queue at its gate (unknown wait),
or be ineligible. The text and JSON include each gate and its acquire command.
A capability that no registry row declares and no kit runner uses is an error that lists the known names.
State a constraint with `--pin main|mini2|devbox`, or give `--must-local-reason TEXT`
for main. Report signing, attached phones and the user keychain as capabilities.
Devbox OS and architecture come from registry tags or the next hourly runner
probe. Missing evidence for a requested constraint closes that candidate.

Among open hosts, compare spare cores after charging this claim against the
active admission window. Devboxes retain pool tiers and bounded project affinity.
Prefer a remote with at least 80% of main's remaining cores. Profiles are
heavy, medium and light. Main uses its configured profile, mini2 medium reserves
2 cores/4 GiB/8 GiB, and the devbox heavy pool covers medium and heavy requests.
Explicit weights override the corresponding defaults.

Devbox-run sends a shallow or partial checkout as one commit after verifying that the selected tree is complete locally. Under the lease it repairs the generated workspace before handing it to a command, including flat-directory ↔ gitlink changes. For saved patches, previous-run attribution and cache retention, see [devbox-run](devbox-run.md).

Run `claim-any` in the long-lived owner with its PID. It enters one machine's
existing queue and changes queues if denied there and another host opens.
`--wrapper` marks an unbound main lease for workload binding. On success read
`machine` and `lease`, dispatch to that host, and use the printed return command.
A mini2 return requires the runner's generation/run-matched clean receipt.
Placement decisions have `type=placement` in `host-samples/admission.ndjson`.

**Owner registry migration.** With registry writers quiescent, run these commands
from the installed checkout. Use rollback only to revert the migration.

```sh
python3 scripts/place-registry.py apply --registry ~/.claude/orchestrator/_shared/resources.tsv
python3 scripts/place-registry.py rollback --registry ~/.claude/orchestrator/_shared/resources.tsv
```

Apply merges `cmake-native`, `node`, both qualified Xcode compile capabilities, `ios-sign`,
`device:iphone8`, `device:iphone11`, `device:s21` and `user-keychain` into the
main build row. Device leases and signing approvals still apply. Rollback uses
the exact sibling `resources.pre-place.tsv` and refuses intervening edits.
Mini2 retains its separately qualified capability list.
If the main registry already has a pre-placement backup, add `node` to the
existing `caps=` list on the `heavy-build` row rather than rerunning the initial
migration or replacing its backup.

## Full-package build placement

`heavy-build.sh` uses `res claim-any` by default. Declare a capability with
`HEAVY_BUILD_NEED` and supply the recipes for hosts that can run the work. It
prefers a compatible devbox, then mini2, then main among hosts that can admit
now. If none can admit now, it queues on the first eligible host and can move
when another opens. The local command after `--` is the main-mini fallback.
Remote execution uses the selected lease with the matching runner and takes
no main-mini build or lane hold.

For devbox, set `HEAVY_BUILD_DEVBOX_REPO` (Git root),
`HEAVY_BUILD_DEVBOX_COMMAND` (shell command run in the isolated checkout), and
`HEAVY_BUILD_DEVBOX_OUT` (fresh task output directory). Use
`HEAVY_BUILD_DEVBOX_REF` to pin a commit; the default `worktree` includes tracked
local changes. Set `HEAVY_BUILD_DEVBOX_ARTIFACT` if you need a returned artifact.
The runner applies its normal source and transfer checks. A recipe may also
provide its mini2 form, below, when the same capability is qualified there.

A main-only package must say `heavy-build.sh --needs signing|device|private-inputs|simulator-gui -- COMMAND`
with the one applicable reason. Supply no remote recipe variables. `HEAVY_BUILD_LANE`
is optional for an explicitly pinned main build, not a capacity setting. The
reason is recorded as `needs=<reason>` in the resource log; it grants no signing
or device authorization. A command without a remote recipe or main-only reason
is rejected rather than silently pinned.

For the mini2 form, set the following:

| Variable | Required value for the mini2 form |
| --- | --- |
| `HEAVY_BUILD_NEED` | One of `cmake-native`, `xcode-ios-sim-compile`, `xcode-ios-device-compile-unsigned` |
| `HEAVY_BUILD_SIM_BOOT` | `none`, `warm` or `cold`; any other value fails at once. `warm` and `cold` need `xcode-ios-sim-compile`. See [Simulator boot costs](#simulator-boot-costs). |
| `HEAVY_BUILD_MINI2_REPO`, `HEAVY_BUILD_MINI2_REF` | Local repository path and explicit commit/ref, or `worktree` for tracked changes |
| `HEAVY_BUILD_MINI2_ALLOWLIST` | Path to a JSON array of exact source paths covering the tracked inputs of the current tree. mini2 receives one parentless commit of that tree, so deleted history files are neither checked nor shipped. Inputs must be regular, non-sensitive files. Submodules and untracked inputs are unsupported. |
| `HEAVY_BUILD_MINI2_SNAPSHOT`, `HEAVY_BUILD_MINI2_SNAPSHOT_SHA256` | Path to a T358 format-1 manifest beside its `tree/` and the manifest's pinned SHA-256. Use these together in place of the repo, ref and allowlist. |
| `HEAVY_BUILD_MINI2_COMMAND` | Equivalent unsigned shell command runnable inside the isolated checkout. Invoke Xcode through the runner's PATH wrapper. |
| `HEAVY_BUILD_MINI2_ARTIFACT`, `HEAVY_BUILD_MINI2_OUT` | Relative artifact file path and fresh local output directory. The verified file returns to `OUT/artifacts/<relative path>`. |

For a snapshot, mini2 checks a zero-gap candidate, scans every file, and allows
only relative symlinks that resolve inside the tree. The default payload cap is
12 GiB. Set `HEAVY_BUILD_MINI2_SNAPSHOT_MAX_GIB` to change it. Local tar
packing allows three minutes per started GiB of estimated archive size, with
a ten-minute minimum. Set `HEAVY_BUILD_DISK_GIB` to cover the tar, extracted tree, and build output. The
runner verifies the relocated files against the manifest before starting the
unsigned command. The sandbox denies IP sockets and access to the mDNSResponder
socket and the dnssd and nsurlsessiond Mach services. Before launch, a loopback
TCP connection and a DNS lookup must both fail inside the sandbox. The run
receipt records both hashes, the entry count, and the probe results. macOS
blocks nested `sandbox-exec` calls inside this sandbox. For an Xcode script
phase that needs a nested sandbox, set `ENABLE_USER_SCRIPT_SANDBOXING=NO` if
the project permits it. Other nested sandbox users require a different build
workflow.

The remote build time limit is `HEAVY_BUILD_MINI2_TIMEOUT` minutes (default 10,
maximum 120). `HEAVY_BUILD_DISK_GIB` overrides the claim disk weight;
mini2 package builds default to 16 GiB for the snapshot and build outputs. The mini2 runner binds the wrapper's existing lease, snapshots the
specified inputs, and verifies the returned artifact hash before receipt-matched
cleanup. Keep signing, provisioning and attached-device steps on main.

### Mini2 process budgets and receipts

`res status` shows each live run's leased cores, summed process CPU (`100%` = one
core) and simulator count/limit. A run takes a five-second process-table sample;
`summary.json` contains `receipt.treeUsage` with count, CPU and host load1
peaks/means, separate simulator CPU/count attribution, five offenders (command
name, CPU, scope and numeric job flags only), missed
samples and any sustained overage. The live file is overwritten, and unverified
or stale CPU samples display as `UNKNOWN`. An overage strictly above **2×** the
reservation for at least **30 seconds** emits one deduplicated owner inbox alert
linked to the run and lease project/task, not a worker or board entry;
it does not pause, throttle or terminate the build. Caps are cooperative, not
an OS quota: different tools and multiple simultaneous tool pools can exceed them.
See [the mini2 runner's tool table](../docs/mini2-runner.md#process-budget).

Declare simulator work with `--need xcode-ios-sim-compile` and
`--sim-boot warm|cold`. This makes the
lease exclusive and allows at most one newly booted simulator on a ≤4-core
lease (two on a larger lease). Do not boot simulators outside the runner on
this host. The supervisor accounts for newly booted launchd_sim families when
it can map them, stops a run for a measured simulator-count breach, and verifies
shutdown of its observed simulator UDIDs before release. Baseline and unproved
post-run boots are never shut down. Use `--idle-only --claim-timeout 0` for a
bounded diagnostic that must yield to a new claimant. For an explicitly
approved mini2-only suite, `SUITE_MINI2_IDLE_ONLY=1` adds the same guard to
`run-all`; explicit `--on devbox` disables local fallback.

### Split a development iPhoneOS app build

For a pinned offline snapshot, invoke `scripts/mini2-run.mjs` with
`--snapshot MANIFEST --snapshot-sha256 HEX` and call `xcodebuild` through
the runner's PATH wrapper. Pass Xcode overrides as repeatable
`--build-setting NAME=VALUE` options before `--`. For example,
`--build-setting GCC_TREAT_WARNINGS_AS_ERRORS=NO` matches the main-mini
Webview demo build. Quote the entire assignment if the value contains
spaces or shell characters. Empty values are valid. If the same name is
supplied more than once, the last value wins.

Setting names use uppercase letters, digits and underscores and start with
a letter. Signing, provisioning, development team, bundle ID and output
location settings are reserved, including `DERIVED_DATA*`, `*_DIR`,
`SYMROOT`, `OBJROOT` and `DSTROOT`. The wrapper passes overrides as
individual arguments to Xcode build and build-settings queries. Its
per-run output paths and unsigned snapshot settings are applied last.
Use non-sensitive values, as the runner records `buildSettings` in
`intent.json` and `summary.json`, including the remote execution receipt.
Pass `--watch-pid PID` with the long-lived worker or wrapper PID when
the run must stop with that process.

Run `scripts/ios-split-build.sh` on main with Python 3.12+ and the installed
resource controller. It resolves the ref to a commit, checks the input allowlist
against that commit and history, and runs the selected Xcode build in an isolated
checkout. The two hosts must report identical Xcode version **and build number**
and iPhoneOS SDK version. The selected host checks these again before compiling.
Main fallback works when mini2 is unavailable. The generated build command uses
`-sdk iphoneos -destination generic/platform=iOS CODE_SIGNING_ALLOWED=NO
CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=` and disables automatic package
resolution and updates. Use `--dry-run` to see the exact shell command.

The runner returns one regular tar file with a SHA-256 receipt. The wrapper
checks that digest before unpacking, checks for an unsigned iPhoneOS app with
the requested bundle ID, and writes its per-file, bundle and executable hashes
to `OUT/manifest.json`. Use a **fresh** directory for each build. The source
repo and device stay outside the operation. `IOS_SPLIT_RESULT` reports the
machine, timings, artifact paths and hashes. The remote summary also records
upload time and compile wall time. Local and remote Debug binaries can differ
in hash because their build paths differ. Register the returned product itself.

For signing, the project provides its **reviewed signer command** as a JSON
argv array headed by an absolute executable path (`--signer-command ARGV.json`).
The signer fixes the test app, permitted arguments, signing identity, profile,
paths and receipts in reviewed code. It independently checks the live one-shot
permit at dispatch and prevents reuse. Keep this command with the reviewed
project handoff. The registry supplies data only.

Supply `--identity NAME --entry ID --baseline BASELINE.json`. The baseline is
an owner-attested object with the source `commit`, absolute signed `app` path
and absolute signing `receipt` path for that local build. The wrapper checks
the named permit's `enabled` flag, one-use limit, UTC expiry, exact
`input.manifest_path`, `input.sha256_executable` and `input.sha256_bundle`
against the returned app, then runs the project command under a light
`ios-sign` claim on main. The signer writes `OUT/signed/<app>`,
`OUT/signing/signing-receipt.json` and the shared `user-signing/receipts/ID.json`.
The two receipts must agree. The proposed `user-signing/sign-all.sh --only ID`
in the registry README is absent from the installation as of 2026-11-24.

For a freshly built hash, run with `--unsigned-only`, give the manifest to the
registry owner, then repeat the same command and output directory with
`--resume-sign --entry ID --signer-command ARGV.json --baseline BASELINE.json`.
Omitting either the registered entry or command produces an unsigned handoff.
If the project signer already ran independently, use `--verify-returned --entry
ID --baseline BASELINE.json` instead. This read-only signature check accepts a
consumed, disabled permit with its original pinned hashes and matching receipts. Verification checks the signed leaf
certificate SHA-1, team, strict deep signature, bundle ID, versions and
architectures. It compares canonical entitlement hashes and the sealed SHA-256
of the embedded profile against the baseline. Only names, identifiers and
hashes enter the result. The heavy wrapper and mini2 runner own lease cleanup;
a lost remote cleanup receipt requires the existing mini2 reconciliation
procedure before the resource can be returned.

**Transfer and product limits.** Mini2 accepts a reviewed exact regular-file
allowlist covering the commit and all reachable history. Submodules, symlinks,
untracked dependency trees, and machine-only settings need a different input
snapshot. SwiftPM dependencies must already be present and pinned in that
snapshot. A lock file alone does not supply a private checkout. Every Pod
command, including in a custom build script, uses `COCOA_PODS_ENV=development`.
An unauthenticated smart-HTTP GET for the private tiktok_vesdk Git repository
from the isolated mini2 runner returned **HTTP 401** on 2026-11-24. That probe
establishes network reachability and the need for authorization on that repo
only. Keep private resolution on its authorized source machine. Supply
reviewed, redistributable regular-file inputs. The runner creates and removes
DerivedData, module caches, temporary HOME and checkout per run. Budget for a
cold build on every dispatch.

The default app lands at `split-products/<name>.app`. A custom `--command`
replaces the Xcode invocation and must build offline through the PATH
`xcodebuild` wrapper, honor the unsigned overrides, and produce exactly
`--product`. For an archive, pass a relative `.xcarchive` path. Signing selects
its single `Products/Applications/*.app`. Archives with links, already signed
resources or embedded profiles are unsupported. Nested apps and extensions
need their own bundle IDs, profiles and entitlement comparisons. Keep those
projects on their current path until the project supplies that per-target flow.

#### Webview / vesdk

The T241 volume host is a real dependency-free companion target. The proof
snapshot contains the five files in `T241/source-manifest.json` and matches
all five digests. From the skill checkout, this reproduces the unsigned build
into a new directory (use a fresh output path on each run).

```sh
taskdir="$HOME/.claude/orchestrator/_shared/tasks/R-ios-split-build"
scripts/ios-split-build.sh --project vesdk-mainline --task R-ios-split-build \
  --repo "$taskdir/source" --ref f83d879933aa12668a9fb51e17bd5eabe83c63c9 \
  --allowlist "$taskdir/source-allowlist.json" --xcode-project T180cVolume.xcodeproj \
  --scheme T180cVolume --configuration Debug --product split-products/T180cVolumeHost.app \
  --identity ios-cosign-dh59r4rnry --bundle-id com.example.T180cVolume.host \
  --out "$taskdir/repeat-$(date +%s)" --unsigned-only
```

Webview's reviewed signer is in `vesdk-mainline/tasks/T273/signing/`. Its
three reviews are recorded under T274. T277 signed the proof with that
command and the owner disabled the one-shot entry. The T241 method remains
scoped to its original directories. Verify the returned proof with this
command from the skill checkout:

```sh
taskdir="$HOME/.claude/orchestrator/_shared/tasks/R-ios-split-build"
scripts/ios-split-build.sh --project vesdk-mainline --task R-ios-split-build \
  --repo "$taskdir/source" --ref f83d879933aa12668a9fb51e17bd5eabe83c63c9 \
  --allowlist "$taskdir/source-allowlist.json" --xcode-project T180cVolume.xcodeproj \
  --scheme T180cVolume --product split-products/T180cVolumeHost.app \
  --identity ios-cosign-dh59r4rnry --entry r-ios-split-build-proof-host \
  --bundle-id com.example.T180cVolume.host --out "$taskdir/proof" \
  --baseline "$taskdir/proof/baseline.json" --verify-returned
```

The R14 VESDK/WebView demo and the XCTest runner have additional host
dependencies and nested signing requirements. The helper proof covers the host
app only.

#### VAK

The VAK app generates VideoAgent.xcodeproj and imports its Pod graph from the
`third_party/lynx2video` Git submodule (`apps/ios/Podfile`). Its widget adds
a second provisioning target. The PPE distribution path uses the existing
BITS re-sign job (W753, configuration 23851). For a split development test,
the VAK owner must supply a tracked, reviewed offline dependency snapshot and
generated project or reproducible generator, a test scheme without the widget
or an approved per-target signing flow, and a hash-pinned development signer
and signed baseline for that test app.

#### Lynx

T159 builds effect-sdk.xcworkspace, stages the SDK, installs private Pods, then
builds IESVideoEditorDemo.xcworkspace and prepares the game bundle. T173 and
T180 reuse device artifacts. The T159 H6 registration signs the old app in
place and supplies no argument list. The Lynx owner must supply a standalone
snapshot of the staged SDK, locked Pod sources and prepared game assets, a
command that reproduces the demo from those files, and a registered
out-of-place development signing method with its same-ref baseline.

## Heavy Lock Contract

Follow the [maintained res contract](res-contract.md)
and [build/cache discipline](../SKILL.md#build-discipline); observations never supersede their scope or authorization rules.

The main mini admits weighted compute claims using a fresh host CPU-idle window, available memory,
disk and pressure, with FIFO and bounded bypass. Five-minute load stays visible as diagnostics, not a CPU veto. Capacity is not a number of lanes. `res status` lists
only active local claims and the live headroom gate. IDs such as `heavy-lane-N` are allocated on demand.
Full iOS/Android SDK + host packaging acquires an atomic build/lane pair through `take-build`/`wait-build`,
holding neither while waiting. SG packaging, sustained compiles and long multiprocess tests use `wait-lane`.
Host unit tests without a full native build, single-TU compilation, docs/analysis and device-only work are exempt.
Use one watched long-lived wrapper with finite timeout and return the exact IDs it acquired on every exit.

**Scope is local heavy compute only.** PPE/staging/TCE/BITS/SCM deploys, remote/cloud pipelines, CI runs and
explicit remote/CI procedural deploys are not heavy (`--env test` alone does not establish location): they never take the slot or a lane, never pass `--shared-lock`,
and shared remote/CI entry scripts stay unthrottled. A local `res` lock or `verify-throttle` belongs in a local-only
wrapper, never in the shared entry; `route.mjs --no-local-build` marks the remote case. Lock `--for` purposes are
classified transiently into `deploy`/`build`/null for review; the raw purpose text is never persisted or printed.

## Res Ownership

Lease guards should use `res holder <id> --by <holder>`, not the human-facing status
table. The one-line JSON observation confirms ownership independently of USB probes
and reports existing queued requests. Retry a single failed or `pending` read without
performing device actions while ownership is unconfirmed. See `references/res-contract.md`,
Lease Observations (BC-161), for fields, exit codes, bounded snapshots and probe caching.

Since **2026-11-13**, the routing/global-rules owner maintains the **whole res tool**, handed over by
vesdk-mainline: iphone11/iphone8/s21 device holds, checkouts, take/return/extend/add/note/log, heavy-build,
heavy-lane-* and heavy-check. This repository is the source of truth: `scripts/res/res` (Bash), tests under `scripts/res/`, maintained contract [res-contract.md](res-contract.md). Projects own
their caller wrappers/PID/order/budget, not a second lock/controller. Device policies and existing state stay intact.

`res` masks note text when displaying it, including notes that predate write-time masking.
To check existing notes once without modifying them, run from the kit checkout:

```bash
node scripts/res/note-mask.mjs --audit "${RES_DIR:-$HOME/.claude/orchestrator/_shared}/notes"
```

The audit prints only quoted file names and counts of changed lines. It exits 0 when clean,
1 when notes need masking, or 2 when any note could not be checked.

The registered shared test phones **iphone8, iphone11 and s21** are authorized for our own app tests. While holding
one through `res`, a worker may tap Allow/Authorize/Trust/OK on our app and system dialogs it triggers, including
camera, microphone, photos, notifications, local network, tracking, developer trust, USB debugging and install
confirmations, without per-prompt approval or a button whitelist. The personal iPhone 15 Pro Max is `policy=never`,
and no worker may operate it or any device absent from the `res` registry. Leases are at most 2 h and must be returned;
back up app data before destructive reinstall/wipe/erase (app data holding login sessions is never copied: a user card approving the step and accepting the loss plus a verified APK/IPA backup suffices); never enter personal-account credentials, passwords or
verification codes, and make no purchases. If Codex refuses an allowed prompt, re-route that step to Claude rather
than asking the user to tap it. Irreversible browser actions retain their separate approval rules.

## Shared-device app ownership

`res` stores app ownership in its shared state as `device-apps.json`, keyed by registered device resource ID and bundle ID. Each entry records the owning project, display name, last installed version/build, task and time. `res device-app claim` requires a device lease; an existing owner can change with `--transfer-approved-by` plus a reason. An outstanding cross-project loan blocks another claim until it is replaced, settled or expires. `res device-app check` exits **0** for `OWNED-BY-YOU`, **4** for `OWNED-BY-OTHER`, and **5** for `UNREGISTERED`.

The original owner or current borrower can close a cross-project loan with `res device-app loan-settle --device ID --bundle B --project OWNER_OR_BORROWER --reason "Borrowing task ended; metadata return only"`. This requires no device lease and changes registry metadata only. It returns ownership to the original project/task, closes the loan and prepared reclaim, removes installed approval proofs, and logs `device-app-loan-settle`. The installed name/version remain accurate; the command never stops, installs, uninstalls or launches an app.

New loans record `loanExpiresAt`, defaulting to 24 hours after preparation, and preserve an explicitly supplied `--loan-window-ends-at` deadline. Refreshing the same pending transfer or replacing a borrowed build preserves the expiry. A registry read (`list`, `check`, or a mutation's read) returns an expired active loan or clears an expired pending cross-project transfer under the registry lock and logs `device-app-loan-return`; it performs no app actions. Legacy active loans without an expiry use their recorded time plus 24 hours. Same-project Android restore workflows retain their existing lifecycle. Returning registry ownership does not imply the original owner's build was installed; subsequent device actions must pass the normal installed identity and approval checks.

Standard shared-device brief sentence: “Before any stop, uninstall or install, read the installed app’s display name/version with the platform’s existing read-only command, then run `scripts/device-app-guard.sh`. Do not perform the operation unless it passes; a bundle owned by another project is a stop and report-to-both-orchestrators event.” The guard does not talk to a device. It accepts the resource ID, bundle ID, project, expected display name and the caller-observed name/version. It passes only when the registry and observed identity agree that this project owns the installed app, or when the ID is unregistered and no app with that ID is installed. A successful install must be followed by `res device-app claim` while the lease remains held.

The S21 remains install-over-the-top only: never uninstall or clear app data.

Imported from `/Users/bytedance/.agents/skills/project-orchestrator/scripts/res`, the target of
`$HOME/.claude/orchestrator/_shared/res` per T89 handover. Source SHA-256 is
`24516dbc39f6e7fb783f9f1f33648bb6247600b977a709f1055d2fa76342570a`, also matching T88 `stage/res`.
The handover reports ` M scripts/res` (uncommitted) and last source commits `2bec3be / 1b5b417 / 6397178`;
these are handover evidence, not a fresh git query. Immutable v1.2 code/contract fixtures preserve that baseline.
Tests are the T88-adapted T83/T86/T88 suites from
`$HOME/code/.claude-data/orchestrator/vesdk-mainline/tasks/T88/tmp.o8ieJ1` (166+101+377=644 assertions).
The v1.2 source/contract and saved device/registry fixtures are byte-preserved. Of the 17 imported files,
the T88 and legacy test scripts have local lifecycle adaptations: holders are explicitly stopped/reaped,
and retry mutations wait for observed backoff instead of racing a timer. All 644 imported assertions remain. Compatibility
tests compare CLI help and scratch stdout/stderr/exit transcripts against that baseline, normalizing only
scratch paths and the approved appended `lane3=OPEN|CLOSED` field. Registry, journal, notes and original
metadata fields are compared too; the historical legacy suite covers 27 device/checkout/policy commands.

Change process: branch -> `node scripts/test/run-all.mjs` (leased CN devbox and Mini2; no main-mini
fallback for a full sweep) -> compatibility evidence/review -> **owner switches**
the installation -> owner publishes the dated rules digest and asks callers to acknowledge/re-invoke waiters.
After the switch, `_shared/res` remains the public CLI symlink but points to this repo's `scripts/res/res`.
Do not change hard-coded caller paths, use private locks, migrate live state, or merge over the old installed
target before backup. Use a durable reviewed checkout, not an ephemeral job tree. Installation is never automatic.

### Owner-only cleanup of old main-mini registry rows

After installing the reviewed controller, coordinate quiescence with local allocators and other
registry writers. Run these commands from the durable checkout; workers do not run them against live state:

```bash
registry="$HOME/.claude/orchestrator/_shared/resources.tsv"
python3 -B scripts/local-host-migrate.py --registry "$registry" --prune-legacy-lanes
python3 -B scripts/local-host-migrate.py --registry "$registry" --prune-legacy-lanes --apply
"$HOME/.claude/orchestrator/_shared/res" status local
```

Apply requires `dynamic-local` already enabled. It refuses while any of the three old IDs has a hold
(including stale, pending and weighted holds), or while a local allocator is active. It writes and verifies
an exact `resources.tsv.pre-local-lane-prune` backup, atomically publishes only the row removals, then reads
back the result. Repeat apply is a no-op after success. The `heavy-build` host row, settings, locks and journal
are preserved. An ID used after migration still works with `holder`, `bind` and `return`; it is not a registry slot.

Back up the installed `notes/heavy-build.md` separately before replacing it with [the maintained notes](../scripts/res/notes/heavy-build.md).
Do not restore the registry wholesale after unrelated changes: compare the exact backup to the current
registry under quiescence and reinsert only the removed rows if an owner-approved rollback requires them.

Keep public `_shared/res` caller paths and overrides. A same-task successor verifies the predecessor's
project/task/host and that owned work is gone before returning old IDs and acquiring new ones.


`node scripts/res/test/run.mjs` runs the 644 imported assertions plus lane-3/install/parser/compatibility tests
inside temporary HOME/state/fixture directories. No live take/return, device probe or credential read. Default PID
tables are scratch fixtures because sandboxed host `ps` is denied; only test-created PIDs are checked, with no
global enumeration. Owners may additionally use `RES_TEST_NATIVE_PS=1 node scripts/res/test/run.mjs` for native
process-table qualification where permitted; fixture success does not establish host-probe access. Suites are copied
before running; lifecycle-only adaptations do not change the historical saved script/registry used by the 166-case
legacy regression. Historical matched 166/267-version runs are described in the T89 handover, not claimed here.
The full runner gives these five sequential res suites a 1200-second aggregate budget; each individual suite
has a 300-second deadline. This accommodates their real bounded backoff, not a controller timeout exemption.
New v1.4 fixtures replay pinned/default acquisition, pair contention, timeout, interruption during metadata publication, short-lived tool shells, PID warnings, worker watch and same-task account takeover. Existing fixtures cover exact/rounded 8/32 boundaries, take/wait/recovery, STALE reclaim, optional-lane observation,
same-holder CLOSED-gate re-take, real wrapper missing-lane fallback/pinning/reverse release, wrapped waiter refusal,
atomic registry publication/idempotence and owner install failure/backup/rollback in fake shared state.


`heavyLocks` includes an equivalent status snapshot, bounded 128 KiB `log.tsv` tail and observed `res wait` processes.
Event IDs use journal inode/byte offset, so repeated tails are deduplicated. Purpose, return/reclaim notes and arbitrary
command arguments are never persisted. STALE is established only for a dead recorded **local-host** PID with a complete
process table and a start predating the process snapshot. Remote, legacy, reused-PID, denied or newly acquired locks
remain unverified. Observed age >600s can mark reclaim eligibility, but **only res waits** may perform automatic reclamation.

Build matching uses the holder PID in the build's own wrapper ancestry, never equal session/project names alone.
Full-package candidates require matching slot + lane; native/test heavy candidates require a lane. Diagnostics/device-only
Xcode, ordinary host tests and single-TU compiler processes do not establish a violation. Package builds nested beneath
lightweight drivers remain visible. Process/scope/ancestry/metadata gaps are UNKNOWN; owner verification precedes enforcement.

Holds are reconstructed from take/return/reclaim rows (minute precision), refined with metadata epoch starts. Reports
give lower/upper durations, source and left/right censoring; unknown ends are null, not zero. Active hold lower bounds
stop at the last observation. Journal history may be truncated. **Current res wait does not journal wait starts/timeouts**:
wait timing is inferred only from sampled wait PID/elapsed time (~1s), with acquisition confirmed by matching wrapper
metadata when possible. Disappearance alone is not proof of a timeout or successful acquisition. Wholly missed waits
cannot be reconstructed and no zero-wait claim is made.

## Cache Scope

T83 Part B validated ccache 4.14.3 for the Android SDK native graph (2,791 TUs): cold 0% hits / 1873s, cross-path rebuild
100% direct hits / 82s. These are contract-reported pilot figures, **not today's sampled rates**. Adopt CMake C/CXX
compiler launchers for Android NDK/host CMake-Ninja; not the Xcode generator. The shared cache policy is 96G,
base_dir=/Users/bytedance, hash_dir=false, compiler_check=content. The contract says the shared cache was emptied and
the first real run will be cold. Full APK/Gradle acceptance was not validated by that SDK-only pilot. Gradle pure-build
settings are build cache + idle daemon (300000 ms), two workers and -Xmx6g with a task-private Gradle home. No daemon
when process-exit isolation or signing/login material is involved. Preserve cold/final acceptance and provenance.

Review reports cumulative and sampled-window hit rates separately. Window rates use matching-scope monotonic counter
deltas, weighted by calls rather than averaging percentages. Counter decreases, gaps, scope changes and clipped boundary
intervals are omitted; undetected resets between samples remain a limitation. No calls/no counters means UNKNOWN, not
0% cache effectiveness. A shared cache rate cannot be attributed to a project or used as Xcode/full APK acceptance.

## Route Log Rotation

`route-log.jsonl` holds the last 30 days or more. Older rows are in `route-log-segments/<first>--<last>.jsonl.gz`.
Read the log with `readRecords` or `readRouteLog` from `scripts/lib/route-log.mjs`, which return every row once,
segments included. Reading the file directly gives only the recent rows.

- `node scripts/route-log.mjs migrate` reports the one-time split of the never-rotated log; `--apply` performs it. It
  drops the router's unused `candidates` field and keeps the original as `original.<time>.jsonl.gz`, which no reader opens.
- The nightly review runs `node scripts/route-log.mjs rotate`. It does nothing before the migration, or while less than
  8 MiB is older than 30 days. Segments are never deleted.
- Writers append without a lock, and workers from old releases run for weeks. Rotation therefore replaces the file and
  carries over rows that reached the replaced one. That file, `replaced.*.jsonl`, stays until a later nightly run.
  An interrupted rotation is undone or finished by the next one.
- Those old workers read only the current file, which is why it keeps 30 days.

## Ownership and Task State

Read only `ledger.md`, optional `resource-tasks.json`, directory names under `tasks/`, and dispatch/outcome rows in
`route-log.jsonl`. Both `~/.claude/orchestrator` and `~/code/.claude-data/orchestrator` are discovered and real ledger
paths deduplicated. Explicit task paths, task worktree/cwd fields and worker names take precedence over project-only
repo paths. Descendants inherit an unambiguous owner. A shared tiktok_vesdk checkout can belong to multiple projects:
without task-specific evidence the owner stays ambiguous, never guessed. Path matching checks directory boundaries.
Within a uniquely owned repo a unique task ID in a worktree basename can suggest an owner for resource shares;
it is labeled `inferred-worktree-id` and **cannot authorize cleanup**. Prefer exact ledger/metadata mappings.

Markdown tables/status fields are best-effort and may be stale. For accurate queue analysis and cleanup evidence,
each project's orchestrator maintains this **non-secret** file alongside its ledger:

```json
{
  "tasks": [{
    "task": "T83-build-cache-audit",
    "status": "queued",
    "changedAt": 1794592800000,
    "activityAt": 1794592800000,
    "ready": true,
    "waitReason": "heavy-build",
    "paths": ["/Users/bytedance/code/repo/.worktrees/task-specific"],
    "workers": ["lynx-view-T83-build-cache-audit"]
  }]
}
```

Use real epoch milliseconds, exact task-directory names and absolute task-specific paths; do not register broad
HOME/root/shared source paths for a task. Update on dispatch, resource wait, retry, activity and close. Allowed waits:
resource/load/memory/heavy-build/dependency/user/network/quota. `ready:true` means its dependencies are satisfied and it
could execute if resources were admitted. CPU idle during unverified waits is only **possible** under-use; explicit
user/network/dependency waits are not under-use. Missing activity/status never authorizes cleanup. A later matching
route reopens a task; failed outcomes alone do not mean abandoned. A final pass/rework outcome supplies a terminal
timestamp and any later dispatch overrides it; newer explicit per-task metadata takes precedence. Without either,
the ledger's global mtime is conservatively used, which can overprotect old tasks.

## Live Idle Hints

Normal sampler mode calls `resource-idle-hint.mjs` after each append. It can also run on its own interval; never
install both without review. Read-only/dry-run samples never write hints. Three consecutive five-minute samples
(4-6 minute spacing, fresh last sample) must have `load1m <6`, CPU idle **>50%**, complete task/lock/process evidence
and **no heavy lock waiters**. Latest ready-but-undispatched tasks need explicit ledger `status: ready` (exact word)
or `resource-tasks.json` `ready:true` with ready/queued/waiting status and no user/dependency/network/quota wait.
Running/terminal/unknown states and observed dispatched processes cannot qualify. A route reopening the task clears
readiness; never infer ready from vague pending/TODO prose or a terminal task mentioning READY elsewhere.

Hints go to `~/.claude/orchestrator/_shared/idle-hints.jsonl`, grouped by exact ledger orchestrator name, at most
once per **60 minutes** per orchestrator (including across projects). Print the exact target/message; sampler prints
delivery text to stderr to keep stdout a JSON record. Exclusive append/cooldown checking prevents duplicate delivery;
stale locks/oversized history need owner inspection, never automatic deletion. Missing targets/metrics mean no hint.
Each orchestrator checks a cheap `tail -n 20` on startup/resume/compact and its patrol wake as required by SKILL.md.
No active Claude session, login, model call or live messaging is needed. This is **hint only**, never dispatch.

## Review and Retention

`node scripts/resource-review.mjs --hours 24 [--json]` reads active JSONL plus six archives, writes only stdout, and
returns 2 for missing coverage/read errors. `--input <telemetry.jsonl>` supports synthetic evidence; `--stdin` accepts
read-only sampler output. One sample cannot establish a day or a continuous duration. Windows use pairs <=10 minutes
apart, clipped at the requested start, with no tail/gap extrapolation. Mixed machines are refused. Missing observations
and short-lived processes between samples mean CPU shares are estimates, not complete accounting.

Reports include utilisation, resource-ready queues, contention, admission gate closures, >1 GiB interval swap growth
(allocation, not I/O), package overlap, >=2h idle workers/possible terminal-task orphans, >=1h high-CPU Chrome,
>=2h simulator services and disk trend. Cases carry times/PIDs/owners; project/task shares use cumulative process CPU
and sampled RSS*time. RSS double-counts shared pages and is not physical RAM ownership or promised freed memory.
They also include wait/hold bounds, STALE observations/periods, persistent build candidates with no matching holder,
authoritative gate coverage/overload periods, approved **12/20 lane-aware** entry comparisons (memory 16 GiB), shared ccache rates, and hub
outage observations/periods. Hub durations require two complete adjacent probes with common missing ports; a single
missing-listener sample is flagged but has no invented duration. Onset/recovery is bounded by probes, not exact.

Two advisory misuse checks use only persisted enum/timing data: `lock_taken_without_local_heavy_work` and
`lock_wait_without_local_heavy_work` flag a hold/wait whose classified purpose is `deploy`, lasts >=1 minute, and whose
complete process samples show no matched local heavy root for that holder/owner. Remote-entry findings flag scanned
project scripts (bounded, fail-open; `.git`/dependencies skipped) that combine CI/remote markers with a local `res`
lock or `verify-throttle`. Both are advisory: never reclaim a lock, kill a process or change admission from them; verify
the brief/wrapper with the owner.

`utilisation` includes CPU hours idle >50% with explicitly ready tasks, authoritative combined-gate hours, memory
mean/min/max available GiB and pressure hours, observed local claim-hours, queue wall-hours and task-hours,
and top correlated causes (no ready tasks / user / admission gate / quota / ready but undispatched).
Every metric carries its own observed coverage; no coverage is UNKNOWN, not zero. Numbered lease IDs
have no fixed capacity denominator. Queue task-hours count multiple waiting tasks, unlike wall-hours.
Causes are diagnostic ledger hints, not proven causal explanations.
`resource-review.mjs` joins default resource logs with quota history; `review-data.mjs` exposes the same utilisation
section in JSON and a three-line text summary. Synthetic `--input`/`--stdin` reports do not implicitly read host quota.
Unused TTADK **tokens** and TRAE per-model high-priority **units** require observed daily rollovers and a last reading
<=30 minutes before reset. They are upper-bound sampled estimates, not exact reset-time counters; absent/far-away
readings and wholly missed resets are UNKNOWN and tokens/units are never summed together.

Above 50 MiB the sampler atomically renames its own active log through `.1` ... `.6`; only the oldest telemetry
archive is removed. Maximum retained telemetry is about 350 MiB; actual days depend on process count. This is
**size-bounded**, not guaranteed 24h/7-day retention. Check report coverage before decisions. Current data files are
0600; avoid exposing the shared folder. Concurrent append/rotation has an exclusive lock; a crash-stale lock is
reported, never automatically deleted. Only the orchestrator may inspect/remove that job-owned lock after verifying
no writer is running. stderr and nightly reports are not auto-pruned by this feature.

`references/nightly-review.md`'s Machine resources step consumes the report, sends each project its concrete cases,
and proposes tuning only within dated user-approved bounds. No main-mini numeric admission changes are
approved here. Treat the old load/memory estimator as historical telemetry, not a tuning range for weighted
admission. Only the controller owner can make an approved enforcement change.

For historical legacy samples, `tuning.direction` reports possibly-too-strict (observed wait for a free resource under a closed gate, >=60% idle,
normal pressure, no swap growth), possibly-too-loose (matching-holder build under an open gate, sustained pressure
and >1 GiB swap growth), conflicting, or insufficient-evidence. These are correlations, not causation or optimal settings.
Bypasses/fan-out/JVM/cache problems must be investigated first. Automatic eligibility requires three full UTC days
with >=80% comparable interval coverage each, one consistent other-lane admission context, a matching authoritative estimator/controller policy, no bypass
candidates, dated valid authorization, and candidate values inside explicit bounds. A human nightly review still
checks comparable tasks and wall/wait outcomes, chooses **one gate at a time** and records rollback conditions.

The nightly hook collects **96h JSON** as well as the 24h report; a 24h run alone cannot satisfy three-day evidence.
If the user later authorizes ranges, record `approvedRanges` as `{"loadGate":[min,max],"loadGateWithOneHeavyTask":[min,max]}` and
`approvalEvidence` as the dated approval reference. Bounds are **null today**: this document supplies no numeric approval.
Outside bounds, thin/conflicting evidence, admission-context or estimator drift means retain 12/20/16 and ask the user in Chinese before changes. Proposals change one load gate at a time; memory stays 16 GiB.

## Cleanup

`bash scripts/resource-cleanup.sh` is read-only inventory + proposed coordination text, no models/messages/writes/
signals. Its implementation and tests are in `scripts/resource-cleanup/`; `protect.json` remains the safety
policy. Installed apply mode requires explicit user authorization, inherited `MINI_CLEANUP_MODE=apply` **and** an
executor `--apply`. Never set apply inside a dry session. The 04:30 launcher uses a date marker and flock, starts
one cleanup coordinator and never auto-stops an old worker; an old cleanup session requires its owner to review/end it.

Ordinary process cleanup requires a known finished/abandoned owner, status age >=2h, **continuous** same-identity idle
CPU history >=2h, and no recent activity anywhere in the bounded task-artifact stat walk. PPID=1/uptime alone is not
enough. Missing ownership/cwd/history/activity, stale inventory, new descendants/PID identity or changed policy vetoes
cleanup. Live orchestrators/hubs/workers and their trees, live task paths, user GUI apps, system/managed services,
Gradle/Kotlin daemons and CoreSimulator remain protected. Unknown/held device leases protect device tools. No device
probe, app-data wipe or lease release is permitted.

Inventory retains **PID/host/epoch start for every res lock**, including heavy-build, lanes, devices and other IDs.
Verified local holders and their complete descendant trees are protected regardless of task status or CPU idleness;
an ancestor action is vetoed by a protected holder below it. Missing/ambiguous metadata, reused PID/start identity or
failed lease reads veto cleanup. The last PID check rereads all holds immediately before every TERM/KILL; telemetry
never returns a lock to make its holder disposable. Remote PIDs are not mistaken for equal local PIDs.

The runtime [session prompt](../scripts/resource-cleanup/session-prompt.md) coordinates **every** roster member by
exact name, with a 20-minute deadline and exact PID/start/hash identities. Silence, offline/ambiguous replies, claims
or new recipients veto the entire tree. Claims are reread before each signal; fresh inventories recheck ownership,
activity, services, leases and original tree membership. TERM then same-identity survivors only after revalidation.
No pkill/killall/process-group signals. Dry-run plans may be empty even when reports contain bad cases.

Continuous sampler JSONL is adapted to the cleanup inventory history schema via `--resource-log`; the identical
PID/start/command-hash contract is used by both. For explicit inventory histories, filenames must be this job's
`inventory*.json`, not sessions/credentials. Apply writes checkpoint audits and an execution flock under
`~/.claude/orchestrator/_shared/resource-cleanup/`. Unfinished process/disk audits or Chrome recovery block new work.

Chrome is the sole user-GUI exception: sustained high-CPU GUI Chrome plus full tree release and no protected member.
After termination starts, `finally` attempts direct binary `nohup ... --restore-last-session`, checks a new main
process and NEW Native Host ping/status log, and retries once. This is startup evidence, not tool connectivity:
the coordinator must reconnect through the already authorized browser tool and perform a read-only check; failure
is BLOCKED to the global-rules owner, without reading cookies/profiles or login storage. Partial failure/normal interruption
still triggers restoration. TERM/HUP/INT are controlled exceptions that unwind through recovery; repeated termination
signals are ignored during that restoration. Original handlers are restored afterwards. SIGKILL of the executor,
crash or power loss cannot guarantee `finally` runs.
Even successful host startup returns `BLOCKED_browser_reconnect_pending` (exit 2) and stops further actions. Only
an actual authorized read-only browser-tool check may mark the job-owned audit's `browser_connection` verified;
the session prompt describes the receipt update. Missing/failed restoration or pending reconnect blocks later executors.

Disk cleanup is separately guarded by `disk-cleanup.py`. Default `build-artifacts.json` has an **empty allowlist**.
Only reviewed disposable **self-made build clones/templates** may be registered with exact canonical path, project/
task, `created_by:orchestrator`, kind and unique nonce, and an identical `.resource-build-artifact.json` marker inside
the generated tree. Register at creation, never retroactively label a user tree disposable. Never register source
worktrees, normal caches, task reports, release-referenced artifacts or trees containing credentials/signing/configs.
Below 1 TB, the planner checks terminal quiet task, >=2h artifact inactivity, no live owner/process/path/held-device
dependency and every orchestrator's **artifact identity** release. It refuses symlinks/special files, `.git`, `.env`,
auth, keys/profiles and unregistered roots. The executor resamples disk/protections/claims/registry and exact tree
metadata, audits first, then deletes descriptor-relative without following symlinks. Changed trees are preserved;
partial failures remain `running` for manual review. Never invoke the disk executor directly from the routing worker.

## Privacy and Installation

Hub foreground supervisors pass the same account `search-proxy.log` path as `ensureSearchProxy`. Their stdout/stderr
logs are bounded at **8 MiB each plus one archive**, with child output handled by the rotating writer. Failure state
under `hub-launchd/<account>.state.json` backs off 30s, 60s, 120s, 240s (cap 15 minutes); the fifth consecutive failure
becomes **BLOCKED**. The next KeepAlive process stays in blocked standby without child-start loops. Only 60 seconds
of stable list/proxy health resets failures. The sampler reads only these state files and log sizes; nightly review
reports BACKOFF/BLOCKED, oversized logs and UNKNOWN diagnostics separately from listener uptime. Owner repairs the
cause, clears the reviewed job-owned state and restarts the agent (or starts a reachable hub); never read auth storage.

Raw process arguments are transient in memory for classification/attribution/hash only. Persist executable name,
safe cwd and owner IDs, never arbitrary argument/prompt/env values, URL queries, token/password/API-key flags or
bearer strings. No environment/open-file lists, profile/session/cookie/keychain/CLI auth files or account registry
are read. Known credential-like metadata paths are refused. Login required => BLOCKED with what needs signing in.

The **orchestrator**, after installation approval and the complete unsandboxed host dry run above, may install the two agents. Use the durable skill
checkout, never this temporary worktree. Commands below are documentation, not run by this task:

```sh
SKILL="$HOME/.agents/skills/project-orchestrator"
STAGE="$HOME/.claude/orchestrator/_shared/resource-agents-reviewed"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/.claude/orchestrator/_shared/resource-cleanup"
node "$SKILL/scripts/render-resource-agents.mjs" --directory "$STAGE"
plutil -lint "$STAGE/com.user.resource-sample.plist" "$STAGE/com.user.resource-cleanup.plist"
install -m 600 "$STAGE/com.user.resource-sample.plist" "$HOME/Library/LaunchAgents/com.user.resource-sample.plist"
install -m 600 "$STAGE/com.user.resource-cleanup.plist" "$HOME/Library/LaunchAgents/com.user.resource-cleanup.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.user.resource-sample.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.user.resource-cleanup.plist"
```

Renderer records the actual absolute Node path and PATH (launchd has no interactive shell/nvm), XML-escapes paths,
refuses overwriting staged plists and leaves cleanup `dry`. No RunAtLoad or KeepAlive. StartInterval 300 and 04:30
follow local macOS scheduling; sleeping machines may produce gaps or a late calendar run, so use actual timestamps.
Do not install a second 04:30 agent: one owner/coordinator only. Review/transfer any existing job
before bootstrapping these. Applying cleanup needs a separate authorization after complete dry-run/coordination and
browser recovery qualification; merely installing these dry templates is not approval to signal/delete anything.
For hub rendering, omit `--node` to use absolute `process.execPath`; never substitute `$(command -v node)` under
nvm/zsh. An override must be absolute (obtain it via `node -p 'process.execPath'`); bare `node` is rejected.

## Installed State

Owner-reported **2026-11-13**: SessionStart hook installed in `settings.json`; four agents
`dev.project-orchestrator.hub.{ttadk,trae,main,b}` installed; terminating idle hub b was verified to restart it in
~35s. `com.user.resource-sample` runs every **300s** and `com.user.resource-cleanup` at **04:30 local time** with
**`MINI_CLEANUP_MODE=dry`**. Installed sampling at load ~17 exposed the former CPU timeout; this edit raises its
independent budget to 4s. Complete sampling at load ~20 still needs owner host acceptance, not a synthetic claim.
These facts come from the brief; this edit-only task does not reinstall, read settings/sign-ins, or alter cleanup mode.

For removal, first confirm no cleanup/recovery is running, then `launchctl bootout "gui/$(id -u)/com.user.resource-sample"`
and `launchctl bootout "gui/$(id -u)/com.user.resource-cleanup"`. Keep audits/history; do not delete old process state.

Validation (fixtures use isolated temporary state, never the live shared installation):

```sh
node scripts/test/resource-scenarios.mjs
node scripts/test/resource-nightly-scenarios.mjs
node scripts/test/resource-lock-scenarios.mjs
node scripts/test/run-all.mjs
python3 -B scripts/resource-cleanup/test_cleanup.py
python3 -B scripts/resource-cleanup/test_disk_cleanup.py
node scripts/resource-sample.mjs --read-only --json
node scripts/resource-review.mjs --hours 24 --json
node scripts/resource-review.mjs --hours 96 --json
```

Full sweeps and selections of more than three suites run from committed `HEAD` through `devbox-run`
and `mini2-run`. They never fall back to main-mini execution. `--changed [--base origin/main]`
selects by name, imports and known component paths, including working-tree changes. Use `--files`
for an explicit list or to cover a dependency that the heuristic does not see. Up to three focused
suites run locally by default; choose `--on devbox` to offload them too. Commit before offloading
`--changed`, so the remote executes the code used for selection. `--no-claim` is for runner fixtures
or interactive overrides; non-interactive callers must record `SUITE_NO_CLAIM_REASON`.

On the main mini, managed suites share three admission slots and use niceness 15 (or inherit a
lower CPU priority). Direct suite invocations wait once two are active and print the `run-all.mjs
--files` hint. Keep to two concurrent suites per worker; normal `run-all` is serial locally. A pending
`take-build`/`wait-build` pauses new starts; active suites are not interrupted. Locks live under
`_shared/kit-suites` and follow owning processes. The owner may set `kit-suites/limit` to 1–16 with
suites drained. Use `nice`, not macOS `taskpolicy -b`: the same gate fixture took 2.40 s under
`nice -n 15` and 5.01 s with `taskpolicy -b` added, and stricter I/O throttling can skew watchdogs.

Full host attribution, full-probe timing, actual message round trips, browser reconnect/recovery and actual launchd
scheduling require authorized host qualification. Unit tests do not substitute for those boundaries. Process identity
check-to-signal and tree metadata check-to-delete still have small races; the design is conservative, not an OS-level
atomic ownership guarantee.


## Resident workers and monitoring delivery

Register every long-running watcher in `<shared>/resident-workers.json` (a JSON array, at most 200 entries):

```json
[
  {
    "name": "autotrader-watch",
    "owner": "FULL-ORCHESTRATOR-SESSION-ID",
    "heartbeatFile": "/absolute/task/path/watch.heartbeat",
    "maxAgeMinutes": 15,
    "notify": "worker-event"
  }
]
```

The resident touches its own regular heartbeat file periodically. The checker reads file metadata only; it never
reads the heartbeat contents or runs a command from the registry. Use a full owner session ID so inbox/watch can
wake that orchestrator. `node scripts/resident-check.mjs --read-only --json` checks without writing. Normal execution
appends one owner-addressed `stalled` event per outage. A healthy observation closes the incident; incident state
persists in `<shared>/resident-check-state.json` beyond worker-event retention. Unreadable registry/heartbeat evidence
is UNKNOWN. Missing registration is UNCONFIGURED, and nightly reports it without claiming a healthy resident.

`templates/launchd/dev.project-orchestrator.resident-check.plist.in` is an uninstalled five-minute LaunchAgent template.
Fill `__NODE__`, `__SKILL__`, and `__HOME__` with reviewed absolute paths, create its log directory, then have the owner
install it through the existing launchd process. Template delivery does not install an agent or launch a resident.

### Main-mini unclaimed load

After landing, install and enable the watchdog as the main-mini user (no `sudo`), with the same Node 22
binary used for the hub LaunchAgents:

```sh
node "$HOME/.agents/skills/project-orchestrator/scripts/unclaimed-load-watch.mjs" --install
```

This required install step renders and lints the plist, enables and bootstraps the five-minute LaunchAgent, and
checks its registration. Rerunning it reuses an identical plist and never overwrites a differing one. Verify the
next sample on the board's main-mini card. On other hosts the sampler is a no-op and installation is refused.
`node scripts/unclaimed-load-watch.mjs --read-only` previews flags without publishing or notifying; sustained CPU
estimates use prior samples from the scheduled job, not time spent by the preview itself.

The watchdog uses only process names and ownership/timing metadata, with cwd read only for candidate PIDs. It never
reads command arguments or kills anything. A matching local build/lane holder or descendant is covered; remote and
unrelated task claims are not. The main-mini card separates unclaimed PIDs into three groups:

- **未登记的重负载进程**: measured CPU at or above 50% of one core for 30 minutes, even if the owning turn ended.
- **长时间未退出的残留进程**: CPU below 5% of one core over a valid sample interval, and either two hours of wall
  time or ten minutes since the distinctly attributed worker turn ended. These rows are marked **空闲** and do not
  affect host load or health.
- **其他未登记的进程**: the same wall-time or ended-turn conditions without evidence of idle or sustained high CPU
  (including when there is no valid sample interval). Unknown or ambiguous turn status does not count as ended.

The card marks the last sample stale after 12 minutes. Owner inbox alerts are deduplicated by process identity; a
resumed worker can see recent flags for its own thread, and a live worker can get a reminder alongside a rules push.
For idle leftovers, verify the PID still belongs to the task before stopping it by PID. If sustained-CPU work needs
rerunning, use `res place`. No change to allocator admission or live config is needed.

The same card's **CPU 占用** section answers a different question: who uses the CPU now. The board collector samples it
every round (`scripts/lib/cpu-use.mjs`): one `ps` and one libproc helper for all processes, compared with the previous
round. No LaunchAgent is needed; the first round after a collector restart only sets the baseline.

- CPU is summed over the process tree of each Claude worker, main conversation or Codex task, then over named software.
  While load is above the core count the card lists the top five and one line for the rest, otherwise only the first.
- Children that already exited are counted through their parent's totals (**已退出进程**). A detached process keeps the
  session it was last seen under; otherwise the watchdog's workspace matching or its task directory names the task.
- A process that both started and exited between two samples after its parent had gone cannot be attributed. It is part
  of **内核和无法归属的进程**, the measured busy CPU that no listed process explains.
- High load with idle CPU is stated separately. A failed sample keeps the last result with its time and the failure time.

This section never notifies anyone and does not change the 30-minute rule above.

Configure host telemetry delivery in `<shared>/monitor-owner.json` as `{"owner":"FULL-ORCHESTRATOR-SESSION-ID"}`
(or set `MONITOR_OWNER` for the monitor process). Sampler, lock telemetry, hub supervisor failures and resource
freshness timeouts append `stalled`/`failed` worker events. Notifications are limited to one per owner and cause
per six hours; logging continues during the cooldown. Without an owner the notification is UNKNOWN; the owner must
configure delivery before relying on monitoring. Read-only sampling/review never writes notifications. Nightly gather
reports failed collection to that owner independently of its report worker.

`node scripts/quota.mjs --running` lists public worker-event evidence by account: thread, owner, model, first running
event time and last activity time. It needs no codex-worker command. For registered hub threads, a confirmed terminal
turn is excluded even if the old PID still exists. If the thread is idle and the original follower is gone, the command
records an `observed` terminal event for the exact turn without fabricating a worker result. If the hub cannot confirm
status, an attached follower still counts; otherwise the row is UNKNOWN. Non-hub workers remain PID-based.
Normal quota output reports hub `up`, `slow-probe` (HTTP health succeeds but the transport probe times out), and `down`,
alongside supervisor state.
A successful hub recovery refreshes a cached unavailable reading. No monitor restarts a hub.

## Build and cache execution

Moved from SKILL.md (2026-11-16). The installed shared `res` and [maintained contract](res-contract.md)
are authoritative; staged v1.7 source is not evidence of a live owner switch. Run
`res take-build --help` for controller flags. heavy-build.sh has no help flag: set HEAVY_BUILD_BY
(unique holder), HEAVY_BUILD_PROJECT, HEAVY_BUILD_TASK and finite HEAVY_BUILD_TIMEOUT (minutes), then
run `scripts/heavy-build.sh [--watch-pid <worker PID>] [--needs <reason>] -- <command...>`
with the [placement recipe above](#full-package-build-placement). Optional RES_COMMAND selects
the shared entry. On migrated hosts, local `take-build`/`wait-build`/`wait-lane` accept
`--profile heavy|medium|light --cores N --mem-gib GiB --disk-gib GiB`; profile defaults
are hardware-derived and every claim retains its full declared reservation for life.
The wrapper accepts `HEAVY_BUILD_PROFILE`, `HEAVY_BUILD_CORES`, `HEAVY_BUILD_MEM_GIB`.
Acquired IDs are opaque: resolve them with `res slot-host <id>`, inspect
`res pool-capacity local|local-light|mini2`, and return the exact acquired pair through
`res return-build --by <holder> --pid <wrapper-pid>`. Mini2 uses `wait-pool mini2`
with `--profile heavy|light` and explicit core/memory/disk weights. A pin selects an ID, not capacity:
named takes and `HEAVY_BUILD_LANE` use the same weighted gate. Old unweighted holds, if any, must drain.
Declare the cost at the caller. Short QR/OCR/image conversions that take a local lane use
`--profile light --cores 1 --mem-gib 2` (and an appropriate disk weight); use `res pool-capacity local-light`
to check that class. `status local` shows heavy capacity by default. An undeclared claim defaults to
heavy and names its holder, project and task on stderr. Light costs 1 core plus the same 1-core host
margin, not 4 cores; the usual pending reservations and memory, disk, pressure and FIFO gates still apply.
Capacity refusals show measured idle, requested cores, margin and holders. Missing, incomplete or stale
evidence triggers a direct refresh (2-second budget) outside the lease guard. A failed refresh returns
`METRICS_UNAVAILABLE` with the reason; `invalid-config` identifies the malformed configuration file or setting.

Set `HEAVY_BUILD_LOG` to a fresh absolute `.log`, `.txt` or `.out` path when the wrapper should retain
combined build output. After the command and log writer close, the wrapper atomically masks credential-like
property/DSL values in place and reports counts only; the build command's exit code is preserved on success or
failure. Equivalent local wrappers and custom `tee` capture must close their logs before running
`node scripts/mask-logs.mjs --force --task-dir <task-dir> <named-log-file>...`, never a source/build worktree directory.
No path refuses instead of using cwd; `--force` bypasses only the age check. Directory collection requires a freshly claimed
run output directory/ownership marker. The masker skips symlinks, binaries, files above 256 MiB and JSONL rollouts,
refuses tracked targets without exception, and retains rewritten names in a task-dir `mask-rewrites-*.txt` inventory.

When main is selected, one watched wrapper atomically acquires the build and
lane pair, runs the command, cleans up its children and returns the pair by
holder and PID. It holds neither half while waiting. Other local heavy work
uses `res wait-lane`. Use a unique holder, finite timeout and worker liveness
watch; never nest wrappers or adopt someone else's hold. Return a stale claim
only after verifying the same task, host, dead holder and absence of its
workload; see the contract. A timeout means queue or report, not bypass.

Set temporary capacity overrides with [`res cap`](res-contract.md#temporary-capacity-limits),
not direct edits. Review dates and lift conditions create a task on the rules
owner's board. Sampler and full `res status` report overdue or unmanaged values
without changing the gate or automatically lifting a cap.

Approved build discipline (user, 2026-11-13): compile 6, link 1, Xcode `-jobs 6`, Gradle 2 workers.
Use fixed per-base incremental directories, one cold build before acceptance, affected tests in fixes,
no native rebuild without native changes. No worker disk caps; self-made clone/template/cache cleanup
only below 1 TB free on the data disk, with no active need. Real workspace/user-data deletion needs a card.

T83 Part B ccache scope: Android NDK and host CMake Ninja/Makefiles only, not the Xcode generator. Set
both `CMAKE_C_COMPILER_LAUNCHER` and `CMAKE_CXX_COMPILER_LAUNCHER` to `/opt/homebrew/bin/ccache`.
Shared `CCACHE_DIR=$HOME/.vesdk-dev/ccache`, `CCACHE_CONFIGPATH=$CCACHE_DIR/ccache.conf`; max_size=96G,
base_dir=/Users/bytedance, hash_dir=false, compiler_check=content. Allow only approved cache-path
writes or task-scratch data with the shared config, no broad HOME grant, shared-counter reset or
sloppiness. Separate mutable build trees and verify generated compiler commands. Only SDK native
graph acceptance was validated, not full APK/Gradle; first real cache use is cold. Existing enable
notes: `/Users/bytedance/code/.claude-data/orchestrator/vesdk-mainline/tasks/T83/enable-build-cache.md`.

Gradle public/sanitized pure builds use a task-private Gradle home, `--build-cache --daemon --max-workers=2`,
`-Dorg.gradle.daemon.idletimeout=300000`, `-Dorg.gradle.jvmargs=-Xmx6g`. No daemon where process-exit
credential isolation or signing/login material is involved. Omit routine clean/rerun/header regeneration;
stop only the task's own daemon. Cache flags never authorize secrets or signing beyond registered tests.

Devices: put connection/unlocked state, backup, exact take/return and <=2 h deadline in the brief.
Readable app-data backup precedes destructive reinstall/wipe/erase for phones and simulators; iOS
excludes protected `Library/SplashBoard/`, verifies backup before any install, and installs over the
top when saves matter. Only registered iphone8/iphone11/s21; never personal iPhone 15 Pro Max or
unregistered devices. Own-app permission/trust/install prompts are pre-authorized, no credentials/
verification codes/purchases. A Codex refusal of an allowed prompt routes that step to Claude.
Disconnects retain ownership while BLOCKED within the lease deadline, not an unlimited reservation.
