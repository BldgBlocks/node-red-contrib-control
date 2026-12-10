/**
 * Scenario harness — plays data tables through nodes in simulated time.
 *
 * This is the agent's "playback deck": instead of one message in / one
 * observation out (proof flows), a scenario is a table of rows
 *
 *     { t: <ms from scenario start>, payload: <value>, ...extra msg props }
 *
 * The harness advances the shared bldgblocks clock (utils.clock) to each
 * row's timestamp, injects the message, and collects everything the wired
 * output nodes emit — tagged with simulated time. The result is a trend
 * series the agent (or a test assertion) can aggregate: min/max/mean,
 * overshoot, transitions, dwell time, etc.
 *
 * Requirements:
 *   - Nodes under test must read time via utils.clock (see docs/CLOCK.md).
 *   - Flows are loaded through proof-loader's shimFlow so debug nodes and
 *     inject nodes behave.
 *
 * Usage:
 *   const { runScenario } = require("./scenario-harness");
 *   const result = await runScenario({
 *       flowFile: "tstat-block.json",
 *       keepTypes: ["tstat-block"],
 *       registers: [tstatBlock],
 *       rows: [{ t: 0, payload: 66 }, { t: 60000, payload: 75 }, ...],
 *       watch: ["tstat-debug-node"]   // output node ids to collect
 *   });
 *   // result.series["tstat-debug-node"] = [{ t, payload, ...msg }, ...]
 */
const { helper, RED } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");

// Shared utils instance — same singleton the loaded nodes get, so
// utils.clock is the one the harness drives.
const utils = require("../nodes/utils")(RED);

/**
 * Run a scenario against a proof flow.
 *
 * @param {Object} opts
 * @param {string} opts.flowFile - proof flow filename in examples/proofs/
 * @param {string[]} opts.keepTypes - node types to keep (shim filters rest)
 * @param {Array<function>} opts.registers - register functions for kept types
 * @param {Array<Object>} opts.rows - [{ t, payload, ... }] sorted by t ascending
 * @param {string[]} [opts.watch] - output node ids to collect; defaults to
 *   all helper nodes in the shimmed flow
 * @param {number} [opts.startAt=1000000] - simulated epoch start (ms)
 * @returns {Promise<Object>} { series: { nodeId: [{t, ...msg}] }, clock }
 */
async function runScenario(opts) {
    const {
        flowFile, keepTypes, registers, rows,
        watch, startAt = 1000000
    } = opts;

    const flowData = loadProofFlow(flowFile);
    const flow = shimFlow(flowData, keepTypes);

    // Default watch list: every shimmed helper node in the flow
    const watchIds = watch || flow.filter(n => n.type === "helper").map(n => n.id);

    // Default injection target: the first kept-type node in the flow. Rows
    // may override per-row with row.node.
    const defaultTargetId = flow.find(n => keepTypes.indexOf(n.type) !== -1).id;

    const series = {};
    watchIds.forEach(id => { series[id] = []; });

    // Start the simulation BEFORE loading the flow. Nodes capture clock
    // timestamps at construction (e.g. changeover's initStartTime, tstat's
    // startup timer); if the clock is still in real mode at construction,
    // those captures use the real epoch (~1.7e12 s) while simulated time
    // runs from a much smaller value, making elapsed-time math negative
    // and init windows / startup delays never expire.
    const clock = utils.clock;
    clock.startSimulation(startAt);

    // Row-time override: while a row is in flight, collected messages are
    // stamped with the row's ABSOLUTE simulated time (startAt + row.t)
    // rather than clock.now(). Async input handlers may complete after the
    // clock has advanced for the next row; this keeps series timestamps
    // exact per row. The stamp is cleared after each row's quiesce so
    // timer-driven outputs that land later fall back to the clock.
    let pendingTs = null;

    await new Promise((resolve, reject) => {
        helper.load(registers, flow, function(err) {
            if (err) return reject(err);
            try {
                // Attach collectors BEFORE any injection
                watchIds.forEach(id => {
                    const node = helper.getNode(id);
                    if (!node) return;
                    node.on("input", function(msg) {
                        // Stamp with the row time when a row is in flight;
                        // otherwise (timer-driven output) use the clock.
                        const t = pendingTs !== null ? pendingTs : clockNow();
                        series[id].push(Object.assign({ t }, msg));
                    });
                });
                resolve();
            } catch (e) { reject(e); }
        });
    });

    try {
        let lastRowT = 0;
        for (const row of rows) {
            // Advance to the row's timestamp FIRST, then inject. row.t is
            // relative to scenario start, so advance by the DELTA from the
            // previous row (not row.t itself) — otherwise the clock runs
            // ahead of the stamped row times and time-window logic
            // (debounce, timers) sees inflated gaps.
            clock.advance(row.t - lastRowT);
            lastRowT = row.t;
            const target = helper.getNode(row.node || defaultTargetId);
            if (!target) throw new Error(`scenario row targets unknown node: ${row.node || defaultTargetId}`);
            const msg = Object.assign({}, row);
            delete msg.t;
            delete msg.node;
            pendingTs = startAt + row.t;
            target.receive(msg);
            // Yield so async handlers finish before the next advance and
            // before unload tears the nodes down. The row-time stamp stays
            // live across the yield so per-port deliveries all land on the
            // row. One setImmediate is not always enough — tstat awaits a
            // Promise.all of typed-input evaluations — so keep yielding
            // until the event loop is quiet (or a safety cap is hit).
            await quiesce();
            pendingTs = null;
        }
        // Let any trailing interval timers fire at the final timestamp
        clock.advance(0);
        await quiesce();
    } finally {
        clock.stopSimulation();
    }

    // Unload nodes so timers/close handlers are torn down between scenarios.
    // Note: helper.unload() returns a promise; passing resolve as a callback
    // hangs because the helper invokes close handlers with a done callback
    // that conflicts with the promise resolution path.
    await helper.unload();

    return { series, clock };
}

/**
 * Aggregate helpers for scenario series.
 */
const aggregate = {
    /** Numeric min/max/mean/count of a series' payload. */
    stats(seriesArr, prop = "payload") {
        const vals = seriesArr.map(m => m[prop]).filter(v => typeof v === "number" && isFinite(v));
        if (!vals.length) return { count: 0 };
        return {
            count: vals.length,
            min: Math.min(...vals),
            max: Math.max(...vals),
            mean: vals.reduce((a, b) => a + b, 0) / vals.length
        };
    },

    /** Count of false->true transitions of a boolean payload. */
    transitions(seriesArr, prop = "payload") {
        let count = 0;
        let prev = null;
        for (const m of seriesArr) {
            const v = !!m[prop];
            if (prev === false && v === true) count++;
            prev = v;
        }
        return count;
    },

    /** Duration (ms) the payload stayed truthy, total across the series. */
    dwellTime(seriesArr, prop = "payload") {
        let total = 0;
        for (let i = 1; i < seriesArr.length; i++) {
            if (seriesArr[i - 1][prop]) total += seriesArr[i].t - seriesArr[i - 1].t;
        }
        return total;
    }
};

function clockNow() {
    return utils.clock.now();
}

/**
 * Yield to the event loop repeatedly until it is quiet.
 *
 * A single setImmediate is not enough for nodes whose input handlers await
 * multi-step async work (e.g. tstat's Promise.all of typed-input
 * evaluations): the send() can land several microtask/macrotask rounds
 * later. Keep yielding while a fresh setImmediate chain is still pending,
 * bounded by a safety cap so a misbehaving timer can't spin forever.
 */
async function quiesce(maxRounds = 50) {
    for (let i = 0; i < maxRounds; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

module.exports = { runScenario, aggregate };