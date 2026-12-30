# Full fixture placement

`node scripts/test/run-all.mjs` runs Linux-compatible suites in `devbox-cn`
through `devbox-run.mjs` and Darwin-only suites through `mini2-run.mjs`.
The existing `--on devbox` option explicitly requests this remote placement;
`--on local` remains an operator override. Small selections still default to
local execution. Remote children cannot dispatch another remote batch.
The isolated Darwin fixture environment retains native `/usr/sbin` and `/sbin`
tools even when its non-login parent PATH omits them. Caller PATH entries and
test-specific shims still take precedence; the caller environment is unchanged.

| Suite formerly kept local | Default destination | Reason |
| --- | --- | --- |
| `devbox-run-scenarios.mjs` | devbox | Git/Python fixtures and PATH transport shims; no native macOS requirement. |
| `devbox-tree-scenarios.mjs` | devbox | Scratch repositories, disks and process trees; Linux-compatible fixtures. |
| `worker-inbox-fix-scenarios.mjs` | devbox | Scratch homes, fake accounts and fixture transport; no local account dependency. |
| `worker-inbox-scenarios.mjs` | devbox | Scratch homes and fixture worker/hook transport; no macOS dependency. |
| `mini2-scenarios.mjs` | mini2 | Includes actual Darwin sandbox, TCP/DNS isolation and nested-sandbox checks. |
| `mini2-res-scenarios.mjs` | mini2 | The three long Darwin runs of the resource tests, side by side in scratch registries. |
| `device-kit-ios-interaction-scenarios.mjs` | mini2 | The real Darwin `lsof` listener contract, and the device commands on a Mac. |
| The other `device-kit-*` suites | devbox | Fixture phones and Apple tools. The one native tool, `lsof`, is answered from `/proc` by `fixtures/linux-wda`; `device-wda-listener.py` checks the same contract against both. |

Both transports own their remote admission and cleanup. Neither takes a main
mini lane. The ordinary Mini2 batch runs up to five suites at once in one lease.
It reserves whole cores from the summed CPU of the suites that can overlap (one
core when unknown), memory estimated from their RSS, and 2 GiB disk. These
are admission weights, not caps. Concurrent landings use measured admission and
FIFO; a merely held slot is not a reason to skip an atomic claim.

The Darwin device-kit suite uses fixture phone identifiers and tool shims;
`mini2-scenarios.mjs` uses real Darwin sandbox/process tools, not simulators.
Neither uses a fixed host listener, WDA, shared DerivedData or host defaults.
Landing suites always use queued capacity admission, including priority
landings. A standalone machine-wide performance test can request
`mini2-run.mjs --idle-only` explicitly, outside `run-all`. The targeted
`mini2-isolated-sim-scenarios.mjs` declares `mini2Mode: 'simulator'` and boots
one blank device in a separate, capacity-admitted private simulator lease;
it is not part of the routine landing gate.

Each native suite has its own home, temporary directory and tool shims, and
listens only on ports the system assigns, so the ordinary suites can overlap.
The devbox and Mini2 parts start together. In fail-fast mode a failure in either
part stops every wave that has not started; a command that is already running
finishes and returns its lease. The simulator batch stays serial in its own lease.

## The night run on mini2

`alsoNightlyOn: 'mini2'` in `suitePlacements` marks a suite that moved from a Mac to devboxes. The
03:07 job (`nightly-review.sh`) starts `night-suites.mjs`, which runs these suites once on mini2 through
`run-all.mjs --on mini2`, outside the gate and without receipts, for a fault that shows only on a Mac.
To give another suite the same net, add the marker.

- **Low priority.** It takes three suites at a time, and only while nobody holds or waits for mini2.
  When somebody starts to wait, it stops and repeats the unfinished suites later. It does not use
  `--idle-only`, because that lease keeps others out. After 06:00 it starts nothing more.
- **Silent when all pass.** Each run writes `_shared/night-suites/<time>/summary.json`, with a note for skipped
  suites. The last 14 runs are kept.
- **One board task** (`mini2-night-suites-…`) for the rules owner when a suite fails, with the log path.
  While it is open, the same failure adds nothing, and another failing suite adds one note.
- **Five nights in a row without a complete run** go to the same task, with the reason for each night. A complete
  run starts the count again.

By hand: `node scripts/night-suites.mjs run --until HH:MM` (a later local time today).

## Suites in parts

`suiteParts` in `suite-registry.mjs` lists long suites of independent parts. On more
than one devbox worker the runner starts the parts instead of the suite and reports one
result for the suite, whose printed time is the sum of its parts. `SUITE_PART=k/n` selects a
part (`fixtures/suite-part.mjs`); a direct run of the suite runs them all. Each part
has its own entry in `suite-durations.json`.

## Width and widening

A run plans its width from live `res` admission, for devbox slots and for Mini2:

- A failed or timed-out query is tried up to three times within 30 seconds. If it
  still fails, the log says `capacity probe failed` with the cause. `no live
  admitted width` means that `res` answered and no request fits; it names the gates.
- `facts-stale` means that no devbox run renewed the hardware facts for an hour.
  The runner renews them before it claims, so the plan uses the live headroom
  answer for that host instead of counting it as full.
- When less than half of the useful width is admitted, and the remaining work would
  take longer than its longest suite at that width, the run hands out only part
  of the queue: about 2 minutes of work at first, then up to 10 minutes while the
  width does not grow. After each wave it plans again for the suites that have not
  started. Sharded fail-fast runs already work in waves and plan again after each.
- Nothing is held between waves. The next claim goes through normal admission and
  FIFO, and a suite that has started is never restarted or moved.
- If a later probe fails, the run requests its last layout again.
- `SUITES WIDTH [devbox] 1 -> 24: more capacity admitted; ...` records each change
  and its reason. Repeated narrow plans are marked `(unchanged)`.
- `--shards` and `--parallel` are caps for a direct run. The landing gate passes
  its first estimate and sets `SUITE_WIDEN=1`, which lets the runner go past it.

Mini2 receives an immutable tracked-source projection at the same pinned HEAD
as the Linux batch. It excludes only the unrelated `devbox-run-scenarios.mjs`
fixture, whose synthetic private-key blocks are rejected by the mini2 content
gate. The exact allowlist and projection receipt are retained outside the
checkout. The normal mini2 path, content, link and final-bundle checks stay on;
no machine-only files or repository history are transferred.

Remote results must be complete and unique, with boolean verdicts and finite
durations. Transport failure after all-pass results is not success. Existing
pinned local retries still distinguish `FLAKY-SHARD` from persistent failures.
JSON results include the execution placement and retain the original shard
details for retries.

Automatic remote unavailability is reported before local fallback. A remainder
containing only the Darwin check uses a light local claim; larger local batches
keep the medium profile. Both reserve 2 GiB and fail closed when admission is
missing, memory/pressure/disk/metrics close the gate, or claim acquisition fails.
The existing explicit `--no-claim` operator/remote-owner guard is unchanged.
