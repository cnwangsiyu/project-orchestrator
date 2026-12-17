# Fixture civil time

A civil-time fixture owns its epoch. Use `fixtureClock()` for the established
Pacific daytime case, or pass the timestamp for a boundary case. Pass its
`args` to a Node child with an explicit environment; use `env()` only when a
fixture needs the clock to propagate through its own nested Node commands.
The clock can be fixed, advancing from a single monotonic anchor shared by
its children, or advancing from each child's preload (the tool-guard case).

For a cross-runtime fixture, write the civil timestamp explicitly to the
fixture file. The clock suite checks the Node policy clock against that file's
native timestamp in Node, isolated Python, and the system shell. Neither
ordinary filesystem writes nor subprocess wall clocks are shifted. Sleeps,
lease and transport admission, and unrelated fixture commands retain real time.

```sh
node scripts/test/run-all.mjs --files fixture-clock-scenarios.mjs
node scripts/test/run-all.mjs --on devbox --no-local-retry --fixture-clock night --report /absolute/night.json
node scripts/test/run-all.mjs --on devbox --no-local-retry --fixture-clock noon --report /absolute/noon.json
```

The matrix option selects the civil time for the clock agreement and night
policy probes on the otherwise normal leased matrix (Linux devboxes and
Mini2). It does not simulate the host's system wall clock. Explicit boundary
and daytime cases keep their own epochs in both variants. Reports record the
variant and the committed remote candidate; old suite receipts cannot be reused
for a clock matrix.
