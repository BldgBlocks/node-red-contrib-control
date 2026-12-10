/**
 * Thermistor scenario tests — proof flow examples/proofs/thermistor-scenario.json.
 *
 * The thermistor block converts a 2-byte ADC reading into voltage and
 * resistance via a fixed-resistor divider:
 *   voltage = raw * Vref / ADC_max
 *   R = R_fixed * voltage / (Vsupply - voltage)
 * Scenarios feed known ADC pairs and verify the physics, plus the
 * unchanged-suppression behavior (identical inputs produce no output).
 */
const assert = require("assert");
const thermistorBlock = require("../nodes/thermistor-block");
const { runScenario } = require("./scenario-harness");

describe("thermistor-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["thermistor-block"];
    const registers = [thermistorBlock];

    function scenario(rows) {
        return runScenario({
            flowFile: "thermistor-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["therm-voltage-watch", "therm-resistance-watch"]
        });
    }

    // Helper: expected outputs for a raw ADC value with the flow's config
    // (R_fixed 10k, Vsupply 5, Vref 5, ADC_max 65535).
    function expected(raw) {
        const voltage = raw * 5 / 65535;
        const resistance = 10000 * voltage / (5 - voltage);
        return { voltage, resistance };
    }

    it("converts ADC pairs to voltage and resistance", async function() {
        // raw 32768 (mid-scale) -> ~2.5V. With Vref == Vsupply the divider
        // formula R = R_fixed * V / (Vsupply - V) yields exactly R_fixed at
        // half scale (V = Vsupply/2). Note 32768 is 0.0245% below true
        // half-scale (32767.5), so R lands a hair under R_fixed.
        const { series } = await scenario([
            { t: 0, payload: [128, 0] } // 32768
        ]);
        const v = series["therm-voltage-watch"][0].payload;
        const r = series["therm-resistance-watch"][0].payload;
        const exp = expected(32768);
        assert.ok(Math.abs(v - exp.voltage) < 1e-9, `voltage ${v} ~= ${exp.voltage}`);
        assert.ok(Math.abs(r - exp.resistance) < 1e-6, `resistance ${r} ~= ${exp.resistance}`);
        // Near half scale the divider balances: R ~= R_fixed
        assert.ok(Math.abs(r - 10000) < 5, "mid-scale raw yields ~R_fixed");
    });

    it("tracks rising resistance as the ADC reading climbs", async function() {
        // The node computes R = R_fixed * V / (Vsupply - V): resistance
        // rises monotonically with raw. (Which direction that maps to
        // degrees depends on where R_fixed sits in the divider — the node
        // only proves the divider math.)
        const raws = [10000, 20000, 30000, 40000];
        const rows = raws.map((raw, i) => ({
            t: i * 60000,
            payload: [(raw >> 8) & 0xff, raw & 0xff]
        }));
        const { series } = await scenario(rows);
        const resistances = series["therm-resistance-watch"].map(m => m.payload);
        assert.strictEqual(resistances.length, 4, "one output per changed input");
        for (let i = 1; i < resistances.length; i++) {
            assert.ok(resistances[i] > resistances[i - 1],
                `resistance rises as raw rises (${resistances[i - 1]} -> ${resistances[i]})`);
        }
        // Verify each value against the physics
        raws.forEach((raw, i) => {
            const exp = expected(raw);
            assert.ok(Math.abs(resistances[i] - exp.resistance) < 1e-6,
                `resistance[${i}] matches divider formula`);
        });
    });

    it("suppresses output when the reading is unchanged", async function() {
        const { series } = await scenario([
            { t: 0, payload: [64, 0] },  // raw 16384: first reading, outputs
            { t: 10000, payload: [64, 0] }, // identical: suppressed
            { t: 20000, payload: [128, 0] } // changed: outputs again
        ]);
        const voltages = series["therm-voltage-watch"];
        assert.strictEqual(voltages.length, 2, "unchanged readings are suppressed");
        assert.strictEqual(voltages[1].t, 1000000 + 20000, "second output at +20s");
    });
});