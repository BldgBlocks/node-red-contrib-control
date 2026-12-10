/**
 * PID scenario tests — proof flow examples/proofs/pid-scenario.json.
 *
 * Flow config: Kp=2, Ki=0, Kd=0, setpoint=50, deadband=0, no output limits,
 * no rate limiting, reverse action (heating: error = setpoint - input).
 *
 * These scenarios play input tables in simulated time and assert the
 * proportional response, the integral accumulation, the deadband behavior,
 * and the run/disable early-exit — all driven by the shared bldgblocks
 * clock so interval-dependent terms (I and D) are exact.
 */
const assert = require("assert");
const pidBlock = require("../nodes/pid-block");
const { runScenario } = require("./scenario-harness");

describe("pid-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["pid-block"];
    const registers = [pidBlock];

    function scenario(rows, flowFile) {
        return runScenario({
            flowFile: flowFile || "pid-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["pid-watch"]
        });
    }

    // The first message ever processed has interval <= 0 (lastTime is set at
    // node construction, before simulation starts), so it takes the early
    // exit with output 0. Subsequent messages compute real PID terms.
    it("first message takes the early-exit path (output 0)", async function() {
        const { series } = await scenario([
            { t: 0, payload: 40 }
        ]);
        const out = series["pid-watch"];
        assert.strictEqual(out.length, 1, "one output");
        assert.strictEqual(out[0].payload, 0, "first message outputs 0");
    });

    it("proportional term responds to error (Kp=2, setpoint=50)", async function() {
        const { series } = await scenario([
            { t: 0, payload: 40 },      // early exit, output 0
            { t: 1000, payload: 40 },   // error=10, P=2*10=20
            { t: 2000, payload: 45 },   // error=5,  P=2*5=10
            { t: 3000, payload: 50 },   // error=0,  P=0
            { t: 4000, payload: 60 }    // error=-10, P=-20
        ]);
        const out = series["pid-watch"];
        // [early-exit 0, 20, 10, 0, -20]
        const payloads = out.map(m => m.payload);
        assert.strictEqual(payloads[0], 0, "early exit");
        assert.strictEqual(payloads[1], 20, "error 10 -> P 20");
        assert.strictEqual(payloads[2], 10, "error 5 -> P 10");
        assert.strictEqual(payloads[3], 0, "error 0 -> P 0");
        assert.strictEqual(payloads[4], -20, "error -10 -> P -20");
    });

    it("integral term accumulates error over time (Ki>0)", async function() {
        // Separate flow with Ki=1 so the integral contribution is visible.
        // Kp=1, Ki=1, Kd=0, setpoint=50. errorSum += interval * error.
        const { series } = await scenario([
            { t: 0, payload: 40 },      // early exit
            { t: 1000, payload: 40 },   // interval=1s, error=10, errorSum=10, P=10, I=1*1*10=10 -> 20
            { t: 2000, payload: 40 },   // errorSum=20, P=10, I=20 -> 30
            { t: 3000, payload: 40 }    // errorSum=30, P=10, I=30 -> 40
        ], "pid-integral-scenario.json");
        const out = series["pid-watch"];
        const payloads = out.map(m => m.payload);
        assert.strictEqual(payloads[0], 0, "early exit");
        assert.strictEqual(payloads[1], 20, "P 10 + I 10");
        assert.strictEqual(payloads[2], 30, "P 10 + I 20");
        assert.strictEqual(payloads[3], 40, "P 10 + I 30");
    });

    it("deadband suppresses output near setpoint (ReturnToZero)", async function() {
        // Separate flow with deadband=5, setpoint=50, Kp=2.
        // Note: the deadband branch always sends (outputChanged uses
        // `!lastOutput || lastOutput !== outputValue`, and lastOutput is 0
        // after the early exit, so the first in-deadband message sends even
        // though the value is unchanged). Subsequent identical in-deadband
        // messages still send because lastOutput tracks 0 == 0... actually
        // the code sends on EVERY deadband message. Assert the values.
        const { series } = await scenario([
            { t: 0, payload: 40 },       // early exit
            { t: 1000, payload: 40 },    // error=10, outside deadband -> P=20
            { t: 2000, payload: 48 },    // inside deadband [45,55] -> ReturnToZero -> 0
            { t: 3000, payload: 52 },    // still inside deadband -> 0
            { t: 4000, payload: 40 }     // outside again -> P=20
        ], "pid-deadband-scenario.json");
        const out = series["pid-watch"];
        const payloads = out.map(m => m.payload);
        assert.deepStrictEqual(payloads, [0, 20, 0, 0, 20],
            "deadband zeroes output inside the band, P responds outside");
    });

    it("run=false forces output 0 (early exit)", async function() {
        // Separate flow with run=false.
        const { series } = await scenario([
            { t: 0, payload: 40 },
            { t: 1000, payload: 40 },
            { t: 2000, payload: 40 }
        ], "pid-disabled-scenario.json");
        const out = series["pid-watch"];
        const payloads = out.map(m => m.payload);
        assert.ok(payloads.every(p => p === 0), "disabled controller outputs 0");
    });
});