/**
 * Tstat + changeover pair scenario tests — proof flow
 * examples/proofs/tstat-changeover-scenario.json.
 *
 * Wiring: inject -> changeover-block -> tstat-block -> 3 watch nodes.
 *   changeover port 1 (msg with isHeating) feeds tstat's isHeating typed
 *   input (isHeatingType "msg"), so changeover selects the mode and tstat
 *   generates the actual heating/cooling call signals.
 *
 * Flow config:
 *   changeover: single, setpoint 70, deadband 2, extent 0, swapTime 60,
 *               initWindow 0, persistState false (no disk writes in tests)
 *   tstat:      single, setpoint 70, diff 2, anticipator 0.5,
 *               ignoreAnticipatorCycles 1, startupDelay 0, heartbeat 0
 *
 * Thresholds:
 *   changeover (single): heating < 70 - 1 - 0 = 69, cooling > 70 + 1 + 0 = 71
 *   tstat (single, heating mode): heatOn = 70 - 1 = 69, heatOff = 70 - 0.5 = 69.5
 *   tstat (single, cooling mode): coolOn = 71, coolOff = 70.5
 */
const assert = require("assert");
const changeoverBlock = require("../nodes/changeover-block");
const tstatBlock = require("../nodes/tstat-block");
const { runScenario } = require("./scenario-harness");

describe("tstat + changeover pair scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["changeover-block", "tstat-block"];
    const registers = [changeoverBlock, tstatBlock];

    function scenario(rows) {
        return runScenario({
            flowFile: "tstat-changeover-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["tc-heating-watch", "tc-above-watch", "tc-below-watch"]
        });
    }

    it("heating mode: changeover selects heating, tstat calls heat below threshold", async function() {
        // 65 < 69 -> changeover mode heating (immediate, initWindow 0).
        // tstat heating: heatOn 69 -> 65 < 69 engages below call.
        const { series } = await scenario([
            { t: 0, payload: 65 },
            { t: 10000, payload: 65 },
            { t: 20000, payload: 69.25 } // inside hysteresis band [69, 69.5]: call holds
        ]);

        const heating = series["tc-heating-watch"];
        const above = series["tc-above-watch"];
        const below = series["tc-below-watch"];

        assert.strictEqual(heating.length, 3, "one output per input");
        assert.ok(heating.every(m => m.payload === true), "changeover selects heating");

        assert.strictEqual(below[0].payload, true, "heating call below heatOn");
        assert.strictEqual(below[1].payload, true, "heating call holds");
        assert.strictEqual(below[2].payload, true, "heating call holds inside hysteresis band");

        assert.ok(above.every(m => m.payload === false), "no cooling call in heating mode");
    });

    it("cooling mode: changeover selects cooling, tstat calls cool above threshold", async function() {
        // 75 > 71 -> changeover mode cooling. tstat cooling: coolOn 71 ->
        // 75 > 71 engages above call; releases below coolOff 70.5.
        const { series } = await scenario([
            { t: 0, payload: 75 },
            { t: 10000, payload: 75 },
            { t: 20000, payload: 70.75 }, // inside band [70.5, 71]: call holds
            { t: 30000, payload: 70 }     // below coolOff: call releases
        ]);

        const heating = series["tc-heating-watch"];
        const above = series["tc-above-watch"];
        const below = series["tc-below-watch"];

        assert.strictEqual(heating.length, 4, "one output per input");
        assert.ok(heating.every(m => m.payload === false), "changeover selects cooling");

        assert.strictEqual(above[0].payload, true, "cooling call above coolOn");
        assert.strictEqual(above[1].payload, true, "cooling call holds");
        assert.strictEqual(above[2].payload, true, "cooling call holds inside hysteresis band");
        assert.strictEqual(above[3].payload, false, "cooling call releases below coolOff");

        assert.ok(below.every(m => m.payload === false), "no heating call in cool mode");
    });

    it("mode swap respects the swap timer (MIN_SWAP_TIME 60s)", async function() {
        // Start heating (65). Push temperature above the cooling threshold
        // (71) — changeover demands a swap but must wait swapTime (60s, the
        // enforced minimum) before switching modes.
        const { series } = await scenario([
            { t: 0, payload: 65 },        // heating mode engaged
            { t: 10000, payload: 75 },    // above cooling threshold: pending swap
            { t: 30000, payload: 75 },    // still counting down
            { t: 59000, payload: 75 },    // 49s into countdown: still heating
            { t: 71000, payload: 75 }     // 61s into countdown: swap executes
        ]);

        const heating = series["tc-heating-watch"];
        // Rows 0-3: heating mode (payload true). Row 4: swap to cooling.
        assert.strictEqual(heating[0].payload, true, "heating mode at start");
        assert.strictEqual(heating[1].payload, true, "swap timer blocks immediate switch");
        assert.strictEqual(heating[2].payload, true, "swap timer still counting");
        assert.strictEqual(heating[3].payload, true, "swap timer still counting at 49s");
        assert.strictEqual(heating[4].payload, false, "swap executes after swapTime");

        // tstat follows the mode: heating call while heating, cooling call
        // once changeover swaps.
        const below = series["tc-below-watch"];
        const above = series["tc-above-watch"];
        assert.strictEqual(below[0].payload, true, "heating call in heating mode");
        assert.strictEqual(below[4].payload, false, "heating call drops after swap");
        assert.strictEqual(above[4].payload, true, "cooling call after swap (75 > coolOn 71)");
    });

    it("mid-band temperature holds the last mode (no oscillation)", async function() {
        // 65 engages heating. 70 is between the changeover thresholds
        // (69..71): mode must hold, not flip.
        const { series } = await scenario([
            { t: 0, payload: 65 },   // heating
            { t: 10000, payload: 70 }, // mid-band: hold heating
            { t: 20000, payload: 70 }  // still mid-band: hold heating
        ]);

        const heating = series["tc-heating-watch"];
        assert.ok(heating.every(m => m.payload === true),
            "mode holds in the changeover deadband");
    });

    it("pair end-to-end: full heating->cooling->heating cycle", async function() {
        // Sweep: 65 (heat) -> 75 (pending swap) -> wait out swap timer ->
        // cooling call -> drop below heating threshold -> swap back -> heat call.
        const rows = [
            { t: 0, payload: 65 },        // heating engaged
            { t: 10000, payload: 75 },    // demands cooling, countdown starts
            { t: 71000, payload: 75 },    // swap executes (61s > 60s)
            { t: 81000, payload: 75 },    // cooling call active
            { t: 91000, payload: 60 },    // below heating threshold: pending swap back
            { t: 152000, payload: 60 },   // 61s later: swap back to heating
            { t: 162000, payload: 60 }    // heating call active
        ];
        const { series } = await scenario(rows);

        const heating = series["tc-heating-watch"];
        const above = series["tc-above-watch"];
        const below = series["tc-below-watch"];

        assert.strictEqual(heating.length, rows.length, "one output per input");
        // Mode sequence: heat, heat, cool, cool, cool (counting down),
        // heat, heat. The swap-back countdown starts at t=91s and expires
        // at t=151s, so the t=152s row is the first heating-mode output.
        const modes = heating.map(m => m.payload);
        assert.deepStrictEqual(modes,
            [true, true, false, false, false, true, true],
            "mode follows temperature with swap timer");

        // Calls: heating call while heating mode & temp < 69; cooling call
        // while cooling mode & temp > 71.
        assert.strictEqual(below[0].payload, true, "heat call at 65");
        assert.strictEqual(above[2].payload, true, "cool call after swap at 75");
        assert.strictEqual(below[5].payload, true, "heat call after swap back at 60");
        assert.ok(above.every((m, i) => (modes[i] ? m.payload === false : true)),
            "no cooling call while in heating mode");
        assert.ok(below.every((m, i) => (!modes[i] ? m.payload === false : true)),
            "no heating call while in cooling mode");
    });
});