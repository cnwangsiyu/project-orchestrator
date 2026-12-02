# Full fixture placement

`node scripts/test/run-all.mjs` runs Linux-compatible suites in `devbox-cn`
through `devbox-run.mjs`, then the Darwin-only suite through `mini2-run.mjs`.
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
mini lane. The mini2 check requests a light profile, one core, 2 GiB memory and
2 GiB disk, with a watched parent and a bounded admission wait.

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
