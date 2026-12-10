/**
 * And/Or debounce scenario tests — proof flows
 * examples/proofs/and-debounce-scenario.json and or-debounce-scenario.json.
 *
 * The and/or blocks suppress consecutive identical outputs within a
 * debounce window (1000ms in these flows). A different output always
 * passes through immediately; a repeated identical output inside the
 * window is dropped.
 *
 * Rows are tagged messages { context: "in1"|"in2", payload: bool }.
 */
const assert = require("assert");
const andBlock = require("../nodes/and-block");
const orBlock = require("../nodes/or-block");
const { runScenario } = require("./scenario-harness");

describe("and/or debounce scenarios (simulated time)", function() {
    this.timeout(10000);

    function andScenario(rows) {
        return runScenario({
            flowFile: "and-debounce-scenario.json",
            keepTypes: ["and-block"],
            registers: [andBlock],
            rows,
            watch: ["and-watch"]
        });
    }

    function orScenario(rows) {
        return runScenario({
            flowFile: "or-debounce-scenario.json",
            keepTypes: ["or-block"],
            registers: [orBlock],
            rows,
            watch: ["or-watch"]
        });
    }

    // ------------------------------------------------------------------
    // AND debounce
    // ------------------------------------------------------------------

    it("and: passes first result, suppresses identical repeat inside window", async function() {
        const { series } = await andScenario([
            { t: 0, context: "in1", payload: true },   // [true,false] -> false (first output)
            { t: 500, context: "in2", payload: true }, // [true,true] -> true (different, passes)
            { t: 1200, context: "in1", payload: false }, // [false,true] -> false (different, passes)
            { t: 1500, context: "in2", payload: false }  // [false,false] -> false (SAME as last, within 1000ms of t=1200 -> suppressed)
        ]);
        const out = series["and-watch"];
        const values = out.map(m => m.payload);
        // false, true, false pass; the final false is suppressed (same value
        // within 1000ms of the previous false output at t=1200).
        assert.deepStrictEqual(values, [false, true, false], "identical repeat suppressed inside debounce window");
    });

    it("and: passes identical repeat after debounce window expires", async function() {
        const { series } = await andScenario([
            { t: 0, context: "in1", payload: true },    // -> false (first)
            { t: 500, context: "in2", payload: true },  // -> true
            { t: 1200, context: "in1", payload: false }, // -> false
            { t: 2500, context: "in2", payload: false }  // -> false again, but >1000ms since t=1200 -> passes
        ]);
        const out = series["and-watch"];
        const values = out.map(m => m.payload);
        assert.deepStrictEqual(values, [false, true, false, false], "repeat after window expires passes");
    });

    it("and: reset clears debounce state", async function() {
        const { series } = await andScenario([
            { t: 0, context: "in1", payload: true },    // -> false
            { t: 500, context: "reset", payload: true }, // reset (no output)
            { t: 600, context: "in2", payload: true }    // -> false again; after reset lastOutputValue is undefined so it passes
        ]);
        const out = series["and-watch"];
        const values = out.map(m => m.payload);
        // After reset, lastOutputValue=undefined so the next false is not
        // "same" and passes despite being within the old window.
        assert.deepStrictEqual(values, [false, false], "reset clears debounce memory");
    });

    // ------------------------------------------------------------------
    // OR debounce
    // ------------------------------------------------------------------

    it("or: passes first result, suppresses identical repeat inside window", async function() {
        const { series } = await orScenario([
            { t: 0, context: "in1", payload: true },   // [true,false] -> true (first)
            { t: 500, context: "in2", payload: false }, // [true,false] -> true (SAME, within 1000ms -> suppressed)
            { t: 1200, context: "in1", payload: false }, // [false,false] -> false (different, passes)
            { t: 1500, context: "in2", payload: true }   // [false,true] -> true (different, passes)
        ]);
        const out = series["or-watch"];
        const values = out.map(m => m.payload);
        assert.deepStrictEqual(values, [true, false, true], "identical repeat suppressed inside debounce window");
    });

    it("or: passes identical repeat after debounce window expires", async function() {
        const { series } = await orScenario([
            { t: 0, context: "in1", payload: true },    // -> true
            { t: 500, context: "in2", payload: false }, // -> true suppressed
            { t: 1200, context: "in1", payload: false }, // -> false
            { t: 2500, context: "in2", payload: false }  // -> false again, >1000ms since t=1200 -> passes
        ]);
        const out = series["or-watch"];
        const values = out.map(m => m.payload);
        assert.deepStrictEqual(values, [true, false, false], "repeat after window expires passes");
    });
});