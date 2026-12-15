# Clock Abstraction & Scenario Harness — Agent Guide

This document is the operating manual for the library's time strategy. It is
written for **agents** (and humans) who will write, migrate, or verify nodes
against simulated time. Read this before touching anything time-related.

## Why this exists

Control logic is full of time: thermostats with startup delays and heartbeats,
ramps that step on intervals, wave engines that tick on phase, alarms that
expire. Testing that logic in real time is slow, flaky, and non-deterministic.
An 8-hour occupancy schedule takes 8 hours to observe; a heartbeat timeout
test needs sleeps; a ramp test needs wall-clock patience.

The fix is a **clock abstraction**: every node reads time through one shared
clock object instead of the globals. In production the clock delegates to
`Date.now()` / `setTimeout` / `setInterval` — zero behavior change. In tests
(or agent tooling) the clock switches to **simulated mode**, where time only
moves when the harness says so:

- An 8-hour scenario plays in milliseconds.
- Results are deterministic — same table in, same series out.
- Timers fire exactly when the schedule says, not when the CPU gets around
  to it.

This is a forward-investment strategy: every node migrated to the clock gains
instant, repeatable, agent-drivable verification for free.

## The clock API

The clock is a **module-level singleton** in `nodes/utils.js` (exposed on the
RED singleton as `RED._bldgblocks_clock` for introspection) and is exposed to
every node via `utils.clock`. It is deliberately NOT per-RED: in tests,
node-red-node-test-helper can hand nodes a different RED object than the test
script uses, and a per-RED clock would split the simulation in two. Nodes
obtain utils the usual way: `const utils = require("./utils")(RED);`

### Node-facing API (use these in node code)

| Call | Real mode | Simulated mode |
|---|---|---|
| `utils.clock.now()` | `Date.now()` | simulated epoch ms |
| `utils.clock.setInterval(fn, ms)` | `setInterval` | registered in sim timer map |
| `utils.clock.setTimeout(fn, ms)` | `setTimeout` | registered in sim timer map |
| `utils.clock.clearInterval(id)` | `clearInterval` | removed from sim map |
| `utils.clock.clearTimeout(id)` | `clearTimeout` | removed from sim map |

**Rule: nodes must never call the global `Date.now()`, `setTimeout`, or
`setInterval` directly.** Always go through `utils.clock`. This is the one
discipline that makes everything else work.

### Simulation control API (harness/agent use only)

| Call | Effect |
|---|---|
| `clock.startSimulation(startMs)` | Switch to simulated mode at epoch `startMs` (default 0). Clears any prior simulation. |
| `clock.advance(ms)` | Move simulated time forward by `ms`, firing due timers in deadline order. Throws in real mode. |
| `clock.pendingTimers()` | Count of pending simulated timers (useful for leak checks). |
| `clock.stopSimulation()` | Clear all simulated timers, return to real mode. |
| `clock.mode` | `"real"` or `"simulated"` (property, not a function). |

### Timer semantics in simulated mode

These match real-time behavior closely enough that node code doesn't need to
care which mode it's in:

- **Deadlines are absolute.** `setTimeout(fn, 500)` scheduled at t=1000 fires
  when the clock reaches t=1500.
- **Intervals re-arm from their deadline** (`t.at += ms`), not from the
  current time. A 1000ms interval advanced by 3500ms fires at 1000, 2000,
  3000 — a catch-up burst with no drift.
- **Callbacks observe their deadline.** During a timer callback,
  `clock.now()` returns the deadline the timer fired for, not the
  post-advance time. This mirrors how `setInterval` behaves in real time.
- **Each timer fires at most once per `advance()` call** — a re-armed
  interval never double-fires inside one burst.

## The scenario harness

`test/scenario-harness.js` is the playback deck. Instead of one message in /
one observation out (proof flows), a **scenario** is a table of rows:

```javascript
{ t: <ms from scenario start>, payload: <value>, ...extra msg props }
```

The harness advances the shared clock to each row's timestamp, injects the
message into a target node, and collects everything the wired output nodes
emit — tagged with simulated time.

### Basic usage

```javascript
const tstatBlock = require("../nodes/tstat-block");
const { runScenario, aggregate } = require("./scenario-harness");

const { series } = await runScenario({
    flowFile: "tstat-scenario.json",   // proof flow in examples/proofs/
    keepTypes: ["tstat-block"],        // node types to keep in the shimmed flow
    registers: [tstatBlock],           // register functions for kept types
    rows: [                            // the data table, sorted by t ascending
        { t: 0,      payload: 68 },
        { t: 60000,  payload: 72 },
        { t: 120000, payload: 66 }
    ],
    watch: ["my-watch-node-id"],       // optional; defaults to all helper nodes
    startAt: 1000000                   // optional simulated epoch start
});

// series["my-watch-node-id"] = [{ t, payload, ...msg }, ...]
```

### Result shape

- `series[nodeId]` — array of collected messages, each stamped `t` (absolute
  simulated ms: `startAt + row.t`).
- `clock` — the shared clock, for post-hoc inspection.

### Aggregates

`aggregate` provides trend helpers over a series:

- `aggregate.stats(seriesArr, prop?)` — `{ count, min, max, mean }` of numeric
  payloads. Use for temperature trends, overshoot, averages.
- `aggregate.transitions(seriesArr, prop?)` — count of `false -> true`
  transitions. Use for cycle counting (calls, alarms, states).
- `aggregate.dwellTime(seriesArr, prop?)` — total ms the payload stayed
  truthy. Use for run-time / duty-cycle analysis.

### Writing a proof flow for scenarios

Scenario flows live in `examples/proofs/*.json` and must be valid Node-RED
editor exports (importable into a real editor unchanged):

1. **Include a `tab` node** and set every node's `z` to its id. Nodes with
   missing/empty `z` fail to instantiate under the test helper.
2. **Put `wires` arrays on the source node** (editor export format). A node
   without `wires` is disconnected.
3. **Fan outputs out to both a `debug` node and a `helper` watch node** on
   the same wire array:
   ```json
   "wires": [[ "my-debug", "my-watch" ]]
   ```
   The shim rewrites `debug` -> `helper` for the test runtime. **Helper nodes
   are terminal** — they receive input but never forward to their wired
   outputs — so a `debug -> helper` chain does NOT work in tests. Wire the
   source node directly to the watch node.
4. **Inject nodes are dropped** by the shim; the harness drives injection via
   `node.receive()`.

### Timing model — what to know before you assert

- **Simulation starts BEFORE the flow loads.** Nodes capture clock timestamps
  at construction (changeover's `initStartTime`, tstat's startup timer, the
  bridge's `startupTime`). If the clock were still in real mode at
  construction, those captures would use the real epoch (~1.7e12 s) while
  simulated time runs from a much smaller value — elapsed-time math goes
  negative and init windows / startup delays never expire. The harness calls
  `clock.startSimulation(startAt)` before `helper.load()`.
- **Rows advance the clock by DELTA, not by `row.t`.** `row.t` is absolute
  (ms from scenario start), so the harness advances by `row.t - lastRowT`.
  Advancing by `row.t` itself would run the clock ahead of the stamped row
  times and inflate every time window (debounce, swap timers, init windows).
- **Rows are injected at their timestamp.** The harness advances the clock to
  the row's timestamp, injects, then waits for the event loop to go quiet
  before the next row. Collected messages are stamped with the row's absolute
  time (`startAt + row.t`), so series timestamps are exact regardless of when
  the node's handler actually ran.
- **Async input handlers are normal.** Many nodes use
  `async function(msg, send, done)`; their `send()` lands on a later tick.
  The harness quiesces the event loop after each row (bounded rounds of
  `setImmediate`) so outputs complete before the next advance and before
  unload. If you write a new harness-driven test and see missing or
  mis-timestamped messages, check the quiesce logic first.
- **Timer-driven outputs** (heartbeat, interval ticks) that fire during an
  `advance()` are stamped with the clock time at their deadline.
- **Always call `clock.stopSimulation()`** (the harness does this in a
  `finally`) and `await helper.unload()` between scenarios. Never pass a
  callback to `helper.unload()` — the callback form hangs; use the promise
  form.

## Migrating a node to the clock

Checklist for any node that touches time:

1. Replace `Date.now()` with `utils.clock.now()`.
2. Replace `setTimeout` / `setInterval` with `utils.clock.setTimeout` /
   `utils.clock.setInterval` (and the matching `clear*`).
3. Store timer ids returned by the clock; clear them in the node's `close`
   handler using the clock's `clear*`.
4. If the node computes ages ("stale for N seconds"), divide
   `utils.clock.now()` by 1000 to keep seconds units.
5. Run the node's existing spec — it must pass unchanged in real mode.
6. Optionally add a scenario spec: build a rows table that crosses the
   interesting thresholds, assert with `aggregate`.

**Migration status:** COMPLETE for all time-using nodes — `tstat-block`,
`changeover-block`, `ramp-block`, `delay-block`, `frequency-block`,
`rate-limit-block`, wave engine (in `nodes/utils.js`), and the network
bridge/point nodes. (`history-collector` and `history-buffer` were
migrated too, but have since moved to `@bldgblocks/node-red-contrib-hvac`
along with their own copy of `utils.js`.) The only remaining
`Date.now()` is the clock's own `real.now` fallback in `nodes/utils.js`
(intentional). `history-buffer`'s `checkHourBoundary` uses
`new Date().getHours()` deliberately — that is wall-clock calendar logic,
not elapsed time. Grep for `Date.now()` / `setTimeout` / `setInterval` in
`nodes/` if you add a new time-using node.

## Testing gotchas (learned the hard way)

- `.mocharc.yml` sets `spec: "test/**/*_spec.js"` — running
  `npx mocha test/anything_spec.js` runs ALL specs. Isolate with
  `npx mocha --no-config --exit --timeout 10000 test/<file>_spec.js`.
- `helper.unload(resolve)` hangs. Use `await helper.unload()`.
- `helper.RED` is undefined; get the singleton via
  `require("/usr/lib/node_modules/node-red/lib/red.js")` (see
  `test/test-helpers.js`).
- `helper.load` silently loads nothing if the flow contains unregistered node
  types — filter with `keepTypes` or register every type present.
- Flows need a `tab` node with all `z` fields pointing at it, or nodes fail
  to instantiate.

## Reference implementation

- Clock: `nodes/utils.js` (`createClock`, `RED._bldgblocks_clock`).
- Harness: `test/scenario-harness.js` (`runScenario`, `aggregate`).
- Proof flow: `examples/proofs/tstat-scenario.json`.
- Scenario tests: `test/tstat-scenario_spec.js`.