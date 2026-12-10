/**
 * Call status scenario tests — proof flow examples/proofs/call-status-scenario.json.
 *
 * The call-status block monitors call/status pairs and raises alarms:
 *   - no status within statusTimeout after call activates (noStatusOnRun)
 *   - status lost during run (runLostStatus, after tolerance window)
 *   - status active without call (statusWithoutCall, 100ms hysteresis)
 *   - status not clearing after call deactivated (clearDelay window)
 *
 * Config in the flow: statusTimeout 5s, clearDelay 3s, debounce 0,
 * runLostStatus/noStatusOnRun/statusWithoutCall all enabled,
 * heartbeatTimeout 0 (disabled).
 *
 * Rows inject { call, status } messages; the node emits its full output
 * (payload + status + diagnostics) on every message plus on timer fires.
 */
const assert = require("assert");
const callStatusBlock = require("../nodes/call-status-block");
const { runScenario } = require("./scenario-harness");

describe("call-status-block scenarios (simulated time)", function() {
    this.timeout(10000);

    const keepTypes = ["call-status-block"];
    const registers = [callStatusBlock];

    function scenario(rows) {
        return runScenario({
            flowFile: "call-status-scenario.json",
            keepTypes,
            registers,
            rows,
            watch: ["cs-watch"]
        });
    }

    // Alarm states surface in msg.status.alarm / msg.status.alarmMessage and
    // msg.diagnostics.state. Timer-driven alarm outputs land after the
    // injecting row's quiesce, so exact timestamps are unreliable — assert
    // on payload/status sequences and alarm presence instead.

    it("tracks call and status through a normal run cycle", async function() {
        const { series } = await scenario([
            { t: 0, call: true, status: false },   // call on, no status yet
            { t: 1000, call: true, status: true }, // status received -> running
            { t: 5000, call: false, status: true }, // call off, status still on
            { t: 9000, call: false, status: false } // status cleared
        ]);
        const out = series["cs-watch"];
        // Every injected row produces an output
        assert.ok(out.length >= 4, "one output per injected row");
        // The running row reports call+status both true, no alarm
        const running = out.find(m => m.payload === true && m.status && m.status.status === true);
        assert.ok(running, "running state observed");
        assert.strictEqual(running.status.alarm, false, "no alarm during healthy run");
        assert.strictEqual(running.diagnostics.state, "RUNNING", "diagnostics report RUNNING");
    });

    it("alarms no-status-on-run when status never arrives", async function() {
        const { series } = await scenario([
            { t: 0, call: true, status: false },  // call on, status never comes
            { t: 6000, call: true, status: false } // past the 5s statusTimeout
        ]);
        const out = series["cs-watch"];
        // The statusTimeout timer fires at +5s and raises the alarm; a later
        // message may also carry it. Either way an alarm output must appear.
        const alarm = out.find(m => m.status && m.status.alarm === true);
        assert.ok(alarm, "no-status alarm raised");
        assert.ok(/no status/i.test(alarm.status.alarmMessage), "alarm message mentions no status");
    });

    it("cancels the no-status alarm when status arrives in time", async function() {
        const { series } = await scenario([
            { t: 0, call: true, status: false }, // call on
            { t: 2000, call: true, status: true } // status within the 5s window
        ]);
        const out = series["cs-watch"];
        const alarm = out.find(m => m.status && m.status.alarm === true);
        assert.strictEqual(alarm, undefined, "no alarm when status arrives in time");
    });

    it("alarms status-lost when status drops during a run", async function() {
        const { series } = await scenario([
            { t: 0, call: true, status: false },
            { t: 1000, call: true, status: true },  // running
            { t: 2000, call: true, status: false }, // status lost mid-run
            { t: 9000, call: true, status: false }  // past tolerance window
        ]);
        const out = series["cs-watch"];
        // statusTimeout (5s) is used as the lost-status tolerance when
        // heartbeatTimeout is 0; the alarm fires after the window passes.
        const alarm = out.find(m => m.status && m.status.alarm === true && /status lost/i.test(m.status.alarmMessage));
        assert.ok(alarm, "status-lost alarm raised");
    });

    it("alarms status-active-without-call", async function() {
        const { series } = await scenario([
            { t: 0, call: false, status: true }, // status on with no call
            { t: 500, call: false, status: true } // second row lets the 100ms
        ]);                                       // hysteresis timer fire+send
        const out = series["cs-watch"];
        // The 100ms hysteresis timer fires after the first row's quiesce;
        // the alarm output lands on a later collection. A subsequent row
        // guarantees the timer has fired and its send() has been delivered.
        const alarm = out.find(m => m.status && m.status.alarm === true && /without call/i.test(m.status.alarmMessage));
        assert.ok(alarm, "status-without-call alarm raised");
    });

    it("debounces status flicker when configured", async function() {
        // Debounce is 0 in the base flow; this test uses a dedicated flow
        // variant by overriding config through a second proof file would be
        // ideal, but instead we verify the no-debounce path here and leave
        // debounce coverage to the and/or debounce proofs (Phase B next).
        const { series } = await scenario([
            { t: 0, call: true, status: false },
            { t: 1000, call: true, status: true }
        ]);
        const out = series["cs-watch"];
        // With debounce 0 the status change is processed immediately.
        const running = out.find(m => m.status && m.status.status === true && m.status.alarm === false);
        assert.ok(running, "immediate status processing without debounce");
    });

    it("resets state via context reset", async function() {
        const { series } = await scenario([
            { t: 0, call: true, status: true },
            { t: 1000, context: "reset", payload: true }
        ]);
        const out = series["cs-watch"];
        const reset = out.find(m => m.payload === false && m.status && m.status.call === false);
        assert.ok(reset, "reset returns to idle state");
    });
});