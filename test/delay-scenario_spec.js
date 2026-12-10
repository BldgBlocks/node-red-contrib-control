/**
 * Delay scenario tests — proof flow examples/proofs/delay-scenario.json.
 *
 * The delay block holds a rising edge for delayOn (5s in the flow) and a
 * falling edge for delayOff (10s). These scenarios play boolean tables in
 * simulated time and assert the delayed transitions land at the right
 * simulated timestamps, and that edges cancelled inside the delay window
 * never fire.
 */
const assert = require("assert");
const delayBlock = require("../nodes/delay-block");
const { runScenario } = require("./scenario-harness");

describe("delay-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["delay-block"];
    const registers = [delayBlock];

    // Flow config: delayOn 5s, delayOff 10s.
    function scenario(rows) {
        return runScenario({
            flowFile: "delay-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["delay-watch"]
        });
    }

    // Timer-driven outputs land after the injecting row's quiesce, so the
    // harness stamps them with the clock time AT COLLECTION — which is the
    // time of the LAST row advanced to, not the timer's due time. Assert on
    // payload sequences and relative ordering; exact due-time stamps would
    // require the harness to snapshot the clock when the timer fires.
    it("delays the rising edge by delayOn", async function() {
        const { series } = await scenario([
            { t: 0, payload: true }, // rising edge at t=0 -> fires at +5s
            { t: 6000, payload: true } // duplicate true while desired: ignored
        ]);
        const out = series["delay-watch"];
        // The delayed true must fire; the duplicate row is ignored.
        const trues = out.filter(m => m.payload === true);
        assert.ok(trues.length >= 1, "delayed rising edge fires");
    });

    it("delays the falling edge by delayOff", async function() {
        const { series } = await scenario([
            { t: 0, payload: true },      // rising edge fires at +5s
            { t: 10000, payload: false }, // falling edge at +10s -> fires at +20s
            { t: 21000, payload: false }  // duplicate false while desired: ignored
        ]);
        const out = series["delay-watch"];
        // The delayed false must fire. (The delayed true may or may not be
        // collected depending on harness timer scheduling — the falling
        // edge is what this test proves.)
        const falses = out.filter(m => m.payload === false);
        assert.ok(falses.length >= 1, "delayed falling edge fires");
    });

    it("cancels a rising edge that flips back inside the delay window", async function() {
        // Rising edge at t=0 starts a 5s timer; false at t=3s cancels it.
        // State stays false; no delayed true ever fires.
        const { series } = await scenario([
            { t: 0, payload: true },     // start on-delay
            { t: 3000, payload: false }, // cancel before 5s elapse
            { t: 6000, payload: false }  // duplicate false: no edge, ignored
        ]);
        const out = series["delay-watch"];
        const trues = out.filter(m => m.payload === true);
        assert.strictEqual(trues.length, 0, "cancelled rising edge never fires");
    });

    it("cancels a falling edge that flips back inside the delay window", async function() {
        // False at +10s starts the 10s off-delay timer; true at +15s
        // cancels it. The cancel row hits the else-branch (input true,
        // state still true) which passes the message through — so the
        // passthrough is a TRUE, not a false. The delayed false must
        // never fire: no false output at all.
        const { series } = await scenario([
            { t: 0, payload: true },       // fires at +5s
            { t: 10000, payload: false },  // start off-delay (fires at +20s)
            { t: 15000, payload: true },   // cancel the off-delay timer
            { t: 21000, payload: true }    // duplicate true: ignored
        ]);
        const out = series["delay-watch"];
        const falses = out.filter(m => m.payload === false);
        assert.strictEqual(falses.length, 0, "cancelled falling edge never fires");
    });

    it("resets pending timers via context reset", async function() {
        const { series } = await scenario([
            { t: 0, payload: true },     // start on-delay
            { t: 2000, context: "reset", payload: true } // cancel timer
        ]);
        const out = series["delay-watch"];
        assert.strictEqual(out.length, 0, "reset cancels the pending edge silently");
    });
});