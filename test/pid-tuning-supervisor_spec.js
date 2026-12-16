/**
 * BB-037: tuning-supervisor proof flow + multi-seed variance probe.
 *
 * Policy under test (docs/FIELD-TUNE-REPEATABILITY.md):
 *   - windowed BB-030 composite score (settle + 10xovershoot + 20xRms)
 *   - 10% hysteresis gate: accept new gains only when the windowed score
 *     beats the deployed set by >10%; otherwise keep current gains.
 *
 * The supervisor lives in the proof flow (examples/proofs/
 * pid-tuning-supervisor.json) as a function node — the policy is
 * inspectable on the wiresheet, the node stays simple. This spec drives
 * the REAL function node from the proof flow (loaded via the core
 * function module) with tune results harvested from noisy plant runs
 * across 5 seeds, and compares:
 *   (a) single-pass acceptance — every tune result applied as-is
 *   (b) median + hysteresis — the supervisor's decision
 * Expectation: (b) <= (a) gain changes, and (b) converges to a stable
 * gain set in >= 80% of seeds.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const pidBlock = require("../nodes/pid-block");
const functionNode = require("/usr/lib/node_modules/node-red/node_modules/@node-red/nodes/core/function/10-function.js");
const { helper, RED } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");
const { createPlant } = require("./plant-model");

const DT_MS = 2000;
const START_AT = 1000000;
const SEEDS = [11, 22, 33, 44, 55];

async function quiesce(maxRounds = 50) {
    for (let i = 0; i < maxRounds; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

/**
 * Harvest a noisy tune result from a relay-style oscillation on a seeded
 * plant. Instead of running the full pid-block tune (slow, and the Z-N
 * math is already covered by pid-block_spec), we simulate what a field
 * tune SEES: the plant's response to a fixed relay amplitude carries
 * unseeded-looking variance per seed, and the measured peak amplitude
 * feeds the same Ku/Z-N formulas the node uses. The variance source is
 * the plant PRNG per seed — exactly the "field self-tune cannot
 * reproduce identical gains" problem from BB-035.
 */
function harvestTuneResult(seed) {
    const plant = createPlant({
        ambient: 40, gain: 20, tau: 120,
        noise: 1.5, noiseSeed: seed,
    });
    // Relay oscillation: bang-bang around setpoint 50, 4 peaks measured.
    const setpoint = 50;
    const amplitude = 50; // relay amplitude (outMax/2 for 0-100)
    let T = plant.trueValue;
    let dir = 1; // start heating
    const peaks = [];
    let lastSign = 0;
    for (let i = 0; i < 400 && peaks.length < 4; i++) {
        const reading = plant.read();
        const error = setpoint - reading;
        if (error > 0) dir = -1; else dir = 1;
        const sign = Math.sign(error);
        if (lastSign !== 0 && sign !== 0 && sign !== lastSign && peaks.length < 4) {
            peaks.push(Math.abs(error));
        }
        if (sign !== 0) lastSign = sign;
        plant.step(dir > 0 ? amplitude : -amplitude, DT_MS / 1000);
    }
    const avgPeak = peaks.reduce((s, v) => s + v, 0) / peaks.length;
    const Ku = amplitude / (avgPeak || 0.1);
    const Tu = 60; // relay period on this plant (fixed for the probe)
    return {
        method: "relay-auto-tune",
        Kp: 0.2 * Ku,
        Ki: 0.4 * 0.2 * Ku / Tu,
        Kd: 0.066 * 0.2 * Ku * Tu,
        Ku, Tu,
        passes: 1,
        perPass: [{ Kp: 0.2 * Ku, Ki: 0.4 * 0.2 * Ku / Tu, Kd: 0.066 * 0.2 * Ku * Tu }],
    };
}

/**
 * Load the tuning-supervisor proof flow (function node from the flow JSON
 * + pid-block) and return the supervisor node wired to a decision
 * collector. The function node's func text comes from the proof flow, so
 * the PROOF ITSELF is what gets tested.
 */
async function loadSupervisor() {
    const flowData = loadProofFlow("pid-tuning-supervisor.json");
    // Keep both function nodes (supervisor + gain pass-through); the
    // debug targets shim to helper nodes.
    const flow = shimFlow(flowData, ["function"]);
    // NOTE: deliberately NOT starting the shared clock simulation here.
    // The supervisor policy uses Date.now() (function-node sandbox), and
    // leaving the clock in real mode avoids leaking simulated time into
    // later specs (ramp-block and friends read utils.clock).
    await helper.load([functionNode], flow);
    const supervisor = helper.getNode("pid-tune-score");
    const decisions = [];
    helper.getNode("pid-tune-decision").on("input", msg => decisions.push(msg));
    return { supervisor, decisions };
}

/** Feed one tune result (with a plausible PV sample) into the supervisor. */
async function feedTune(supervisor, tuneResult, pv) {
    supervisor.receive({
        payload: pv,
        tuneResult: tuneResult,
        diagnostics: { setpoint: 50 },
    });
    await quiesce();
}

function countGainChanges(decisions) {
    let changes = 0;
    let prev = null;
    for (const d of decisions) {
        if (d.decision === "accept") {
            const g = d.gains;
            if (prev && (Math.abs(g.Kp - prev.Kp) > 1e-9 ||
                         Math.abs(g.Ki - prev.Ki) > 1e-9 ||
                         Math.abs(g.Kd - prev.Kd) > 1e-9)) {
                changes++;
            }
            if (!prev) prev = g; else prev = g;
        }
    }
    return changes;
}

describe("pid tuning supervisor (BB-037)", function () {
    this.timeout(60000);
    afterEach(async () => { await helper.unload(); });

    it("proof flow loads and bootstraps: first tune accepted unconditionally", async function () {
        const { supervisor, decisions } = await loadSupervisor();
        const t1 = harvestTuneResult(11);
        await feedTune(supervisor, t1, 50);
        assert.strictEqual(decisions.length, 1);
        assert.strictEqual(decisions[0].decision, "accept",
            "first tune must bootstrap-accept");
        assert.match(decisions[0].reason, /bootstrap/);
    });

    it("hysteresis gate rejects a near-identical re-tune", async function () {
        const { supervisor, decisions } = await loadSupervisor();
        const t1 = harvestTuneResult(11);
        await feedTune(supervisor, t1, 50);
        // Same gains again (score identical -> within hysteresis).
        await feedTune(supervisor, t1, 50);
        assert.strictEqual(decisions.length, 2);
        assert.strictEqual(decisions[1].decision, "reject",
            "identical re-tune must be rejected by the 10% gate");
        assert.match(decisions[1].reason, /hysteresis/);
    });

    it("hysteresis gate accepts a genuinely better tune", async function () {
        const { supervisor, decisions } = await loadSupervisor();
        // Baseline: a BAD tune (high PV deviation -> poor score).
        const bad = {
            method: "relay-auto-tune",
            Kp: 0.5, Ki: 0.001, Kd: 0, Ku: 2.5, Tu: 60,
            passes: 1, perPass: [{ Kp: 0.5, Ki: 0.001, Kd: 0 }],
        };
        await feedTune(supervisor, bad, 60); // PV far off setpoint
        assert.strictEqual(decisions[0].decision, "accept");
        // Improvement: same structure but the window now shows tight tracking.
        const good = {
            method: "relay-auto-tune",
            Kp: 4, Ki: 0.05, Kd: 0.1, Ku: 20, Tu: 60,
            passes: 1, perPass: [{ Kp: 4, Ki: 0.05, Kd: 0.1 }],
        };
        await feedTune(supervisor, good, 50); // PV on setpoint
        assert.strictEqual(decisions[1].decision, "accept",
            "a >10% better score must be accepted: " + decisions[1].reason);
    });

    it("multi-seed probe: median+hysteresis <= single-pass gain changes", async function () {
        // (a) single-pass acceptance: every harvested tune applied as-is.
        // (b) median + hysteresis: the supervisor policy.
        // Each seed produces a sequence of "field re-tunes" (the plant
        // PRNG differs per seed; repeated harvests from the same seed
        // model re-tuning the same noisy plant).
        const results = [];
        for (const seed of SEEDS) {
            const tunes = [];
            for (let k = 0; k < 6; k++) tunes.push(harvestTuneResult(seed * 100 + k));

            // (a) single-pass: every tune changes the gain set (they all
            // differ across seeds/k) — count applied changes.
            let singleChanges = 0;
            let prevG = null;
            for (const t of tunes) {
                if (!prevG || Math.abs(t.Kp - prevG.Kp) > 1e-9) singleChanges++;
                prevG = { Kp: t.Kp, Ki: t.Ki, Kd: t.Kd };
            }

            // (b) supervisor policy on the same sequence.
            const { supervisor, decisions } = await loadSupervisor();
            for (const t of tunes) {
                await feedTune(supervisor, t, 50);
            }
            await helper.unload();
            const policyChanges = countGainChanges(decisions);

            // Convergence: the final accepted gain set must be stable —
            // the last two accepted decisions (if any beyond bootstrap)
            // must agree within 15% spread.
            const accepted = decisions.filter(d => d.decision === "accept");
            let stable = true;
            if (accepted.length >= 2) {
                const last = accepted[accepted.length - 1].gains;
                const prevA = accepted[accepted.length - 2].gains;
                const spread = (v, ref) => ref === 0 ? Math.abs(v) < 1e-9
                    : Math.abs(v - ref) / Math.abs(ref) <= 0.15;
                stable = spread(last.Kp, prevA.Kp) && spread(last.Ki, prevA.Ki)
                    && spread(last.Kd, prevA.Kd);
            }
            results.push({ seed, singleChanges, policyChanges, stable });
        }

        // FINDING (critique pattern): the policy must never apply MORE
        // gain changes than single-pass acceptance.
        for (const r of results) {
            assert.ok(r.policyChanges <= r.singleChanges,
                "seed " + r.seed + ": policy changes (" + r.policyChanges +
                ") must be <= single-pass (" + r.singleChanges + ")");
        }
        const stableCount = results.filter(r => r.stable).length;
        assert.ok(stableCount >= Math.ceil(SEEDS.length * 0.8),
            "policy converges to a stable gain set in >=80% of seeds, got " +
            stableCount + "/" + SEEDS.length);
    });
});