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

Both transports own their remote admission and cleanup. Neither takes a main
mini lane. The ordinary Mini2 batch reserves whole cores from measured suite CPU (one
core when unknown), memory estimated from suite RSS, and 2 GiB disk. These
are admission weights, not caps. The serial iOS device fixture has a scoped
420-second watchdog because focused runs take roughly 290 seconds; other
fixture budgets and individual checks are unchanged. Concurrent landings use measured admission and
FIFO; a merely held slot is not a reason to skip an atomic claim.

The Darwin device-kit suites use fixture phone identifiers and tool shims;
`mini2-scenarios.mjs` uses real Darwin sandbox/process tools, not simulators.
Neither uses a fixed host listener, WDA, shared DerivedData or host defaults.
Landing suites always use queued capacity admission, including priority
landings. A standalone machine-wide performance test can request
`mini2-run.mjs --idle-only` explicitly, outside `run-all`. The targeted
`mini2-isolated-sim-scenarios.mjs` declares `mini2Mode: 'simulator'` and boots
one blank device in a separate, capacity-admitted private simulator lease;
it is not part of the routine landing gate.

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
