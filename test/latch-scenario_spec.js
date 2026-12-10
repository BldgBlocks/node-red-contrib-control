/**
 * Latch scenario tests — proof flow examples/proofs/latch-scenario.json.
 *
 * The latch block is pure logic (no timers), so scenarios here verify the
 * set/reset semantics and that repeated commands are idempotent — the
 * observable behavior an agent can rely on when wiring alarms to latched
 * states.
 */
const assert = require("assert");
const latchBlock = require("../nodes/latch-block");
const { runScenario } = require("./scenario-harness");

describe("latch-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["latch-block"];
    const registers = [latchBlock];

    function scenario(rows) {
        return runScenario({
            flowFile: "latch-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["latch-watch"]
        });
    }

    it("latches on set and holds until reset", async function() {
        const { series } = await scenario([
            { t: 0, context: "set", payload: true },   // latch engages
            { t: 10000, context: "set", payload: true }, // already latched: idempotent
            { t: 20000, context: "set", payload: false }, // set with false while latched: no-op
            { t: 30000, context: "reset", payload: true } // reset releases
        ]);
        const out = series["latch-watch"];
        assert.strictEqual(out.length, 4, "one output per command");
        assert.strictEqual(out[0].payload, true, "set engages latch");
        assert.strictEqual(out[1].payload, true, "repeated set holds latch");
        assert.strictEqual(out[2].payload, true, "set false while latched is a no-op");
        assert.strictEqual(out[3].payload, false, "reset releases latch");
    });

    it("ignores reset before set and repeated resets", async function() {
        const { series } = await scenario([
            { t: 0, context: "reset", payload: true }, // never latched: stays false
            { t: 10000, context: "reset", payload: true } // still false
        ]);
        const out = series["latch-watch"];
        assert.strictEqual(out.length, 2, "one output per command");
        assert.ok(out.every(m => m.payload === false), "reset without set keeps latch false");
    });

    it("stamps observations with simulated clock time", async function() {
        const { series } = await scenario([
            { t: 0, context: "set", payload: true },
            { t: 90000, context: "reset", payload: true }
        ]);
        const out = series["latch-watch"];
        assert.strictEqual(out[0].t, 1000000, "first observation at scenario start");
        assert.strictEqual(out[1].t, 1000000 + 90000, "second observation at simulated +90s");
    });
});