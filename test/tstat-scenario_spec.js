/**
 * Tstat scenario tests — the first consumers of the clock abstraction and
 * scenario harness. These play temperature tables through a tstat-block in
 * simulated time and assert on the aggregated call behavior.
 *
 * See docs/CLOCK.md for the strategy and test/scenario-harness.js for the
 * harness API.
 */
const assert = require("assert");
const tstatBlock = require("../nodes/tstat-block");
const { runScenario, aggregate } = require("./scenario-harness");

describe("tstat-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["tstat-block"];
    const registers = [tstatBlock];

    // Single-algorithm tstat: setpoint 70, diff 2 -> coolOn 71, coolOff 69.
    // startupDelay 0 so calls are not suppressed.
    function scenario(rows, watch) {
        return runScenario({
            flowFile: "tstat-scenario.json",
            keepTypes,
            registers,
            rows,
            watch
        });
    }

    it("calls cooling above the on-threshold and releases below the off-threshold", async function() {
        // Single-algorithm thresholds with anticipator 0.5:
        //   coolOn  = setpoint + diff/2 = 71   (engage above)
        //   coolOff = setpoint + anticipator = 70.5 (release below)
        // The hysteresis band is [70.5, 71].
        const { series } = await scenario([
            { t: 0, payload: 68 },      // below on-threshold: no call
            { t: 10000, payload: 72 },  // above coolOn (71): cooling call
            { t: 20000, payload: 72 },  // still above coolOff (70.5): call holds
            { t: 30000, payload: 70.75 }, // inside band (70.5..71): call holds
            { t: 40000, payload: 68 }   // below coolOff (70.5): call releases
        ]);

        // Port 1 (isHeating passthrough) carries the mode flag; the flow
        // runs isHeating=false (cooling mode). Port 2 (above) is the
        // cooling call. Port 3 (below) is the heating call.
        const above = series["tstat-above-watch"];
        assert.strictEqual(above.length, 5, "one output per input");
        assert.strictEqual(above[0].payload, false, "no call below on-threshold");
        assert.strictEqual(above[1].payload, true, "call engages above on-threshold");
        assert.strictEqual(above[2].payload, true, "call holds inside hysteresis band");
        assert.strictEqual(above[3].payload, true, "call holds inside hysteresis band");
        assert.strictEqual(above[4].payload, false, "call releases below off-threshold");

        // Heating port stays false in cooling mode (no heating call)
        const below = series["tstat-below-watch"];
        assert.ok(below.every(m => m.payload === false), "no heating call in cool mode");

        // isHeating passthrough is false in cooling mode
        const heating = series["tstat-heating-watch"];
        assert.ok(heating.every(m => m.payload === false), "isHeating passthrough false in cool mode");
    });

    it("counts cooling cycles over an oscillating temperature table", async function() {
        // Sweep 66 -> 74 -> 66 twice: each up-crossing of coolOn (71)
        // starts a cycle, each down-crossing of coolOff (70.5) ends it.
        const rows = [];
        const sweep = [66, 68, 70, 71.5, 73, 74, 72, 70, 68.5, 66];
        for (let cycle = 0; cycle < 2; cycle++) {
            sweep.forEach((temp, i) => rows.push({ t: (cycle * sweep.length + i) * 60000, payload: temp }));
        }

        const { series } = await scenario(rows);
        const above = series["tstat-above-watch"];

        // 2 full cycles -> 2 false->true transitions
        assert.strictEqual(aggregate.transitions(above), 2, "two cooling cycles");

        // Dwell time: sum of gaps between consecutive observations while
        // the call was on. Cycle 1 engages at t=240000 (71.5) and releases
        // at t=480000 (70) -> 240s. Cycle 2 engages at t=840000, releases
        // at t=1080000 -> 240s. Total 480s.
        const dwell = aggregate.dwellTime(above);
        assert.strictEqual(dwell, 480000, "total cooling dwell 480s across 2 cycles");
        // dwellTime sums gaps between consecutive collected observations;
        // the harness yields one setImmediate per row, so async-handler
        // outputs can land one row late. Sanity-check the raw series so a
        // future harness timing change fails here with a clear message.
        assert.strictEqual(above.length, rows.length, "one output per input row");
    });

    it("tags observations with simulated clock timestamps", async function() {
        // Verify the harness collects messages with simulated-time stamps,
        // proving the clock abstraction is wired end-to-end. Collected
        // messages are stamped with the row's simulated time (row t plus
        // the scenario start epoch).
        const { series } = await scenario([
            { t: 0, payload: 72 },
            { t: 120000, payload: 66 }
        ]);
        const above = series["tstat-above-watch"];
        assert.strictEqual(above.length, 2, "one output per input");
        assert.strictEqual(above[0].payload, true, "cooling call above on-threshold");
        assert.strictEqual(above[1].payload, false, "call released below off-threshold");
        // Timestamps on collected messages come from the simulated clock
        assert.strictEqual(above[0].t, 1000000, "first observation at scenario start");
        assert.strictEqual(above[1].t, 1000000 + 120000, "second observation at simulated +120s");
        // (row.t values are relative to the scenario start epoch)
    });
});