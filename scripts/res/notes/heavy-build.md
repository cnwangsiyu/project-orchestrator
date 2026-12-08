# Main-mini local compute claims

Portable packages use `scripts/heavy-build.sh` with a remote recipe. Main-only
packages pass `--needs signing|device|private-inputs|simulator-gui`. One watched long-lived
wrapper owns the atomic build/lane pair, runs the workload and returns its own
pair on every exit. Use `res wait-lane` for other heavy local work, and pass the
long-lived holder PID. Remote pipelines and CI do not take local claims.

Admission uses fresh measured 5-minute load, available memory, disk and normal
pressure, plus declared reservations and FIFO with bounded bypass. Choose
`--profile heavy|medium|light` or declare `--cores`, `--mem-gib` and `--disk-gib`.
An ID such as `heavy-lane-N` is a handle, not a capacity unit. Prefer automatic
allocation over `HEAVY_BUILD_LANE` pins. Unknown/stale metrics close the gate;
timeouts mean report or queue, not bypass.

`res status local` shows current claims and measured headroom; `res pool-capacity local`
shows the current default-profile estimate as JSON. Return the exact acquired ID or
use `res return-build --by <holder> --pid <wrapper-pid>` for a pair. A dead
wrapper's reservation stays charged while owned work may be alive. Verify the
same task, holder and host before any recovery; never return another task's hold.

See [the maintained res contract](../../../references/res-contract.md) for the
full CLI and [resources](../../../references/resources.md#build-and-cache-execution)
for wrapper environment variables and logging.
