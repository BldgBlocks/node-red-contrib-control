const assert = require("assert");
const { EventEmitter } = require("events");
const { helper, RED, wait, waitForMessage, expectNoMessage } = require("./test-helpers");
const alarmCollectorNode = require("../nodes/alarm-collector");
const alarmConfigNode = require("../nodes/alarm-config");
const alarmServiceNode = require("../nodes/alarm-service");

/**
 * Minimal stand-in for a child_process spawn result: an EventEmitter with
 * a kill() no-op. Tests drive it by emitting "close" (with an exit code)
 * or "error" synchronously/async after the node wires its handlers.
 */
function fakeChild() {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
}

/**
 * Build a spawn stub that records every invocation and immediately
 * completes each child with the given exit code (default 0 = success).
 * Returns { calls, stub } where calls is an array of
 * { cmd, args, child }.
 */
function spawnStub(exitCode = 0) {
    const calls = [];
    const stub = function(cmd, args) {
        const child = fakeChild();
        calls.push({ cmd, args, child });
        // Defer so the node has a chance to attach handlers.
        setImmediate(() => child.emit("close", exitCode));
        return child;
    };
    return { calls, stub };
}

function buildServiceFlow(overrides = {}, serviceOverrides = {}) {
    // NOTE: x/y coordinates are required on flow nodes. Node-RED classifies
    // any node WITHOUT x/y as a config node (flows/util.js), and the config
    // startup loop treats any property value matching a config-node id as a
    // self-reference — e.g. name: "svc" on id: "svc" triggers a spurious
    // "Circular config node dependency detected" error.
    return [
        { id: "f1", type: "tab" },
        { id: "ac1", z: "f1", type: "alarm-config", name: "test-registry" },
        {
            id: "collector",
            z: "f1",
            x: 100,
            y: 100,
            type: "alarm-collector",
            name: "attic-humidity",
            alarmConfig: "ac1",
            inputMode: "value",
            inputField: "value",
            inputFieldType: "msg",
            alarmWhenTrue: true,
            highThreshold: "50",
            lowThreshold: "10",
            compareMode: "either",
            hysteresisTime: "0.12",
            hysteresisTimeUnit: "seconds",
            hysteresisMagnitude: "2",
            priority: "high",
            topic: "Alarms_Default",
            title: "Alarm",
            onMessage: "The attic humidity is high/low",
            onMessageType: "str",
            offMessage: "The attic humidity is normal again",
            offMessageType: "str",
            tags: "",
            units: "%",
            sourceNodeType: "wired",
            wires: [],
            ...overrides
        },
        {
            id: "svc",
            z: "f1",
            x: 300,
            y: 100,
            type: "alarm-service",
            name: "alarm-relay",
            filterTopic: "",
            filterPriority: "",
            wires: [["out"], ["notifyOut"]],
            ...serviceOverrides
        },
        { id: "out", z: "f1", x: 500, y: 100, type: "helper" },
        { id: "notifyOut", z: "f1", x: 500, y: 160, type: "helper" }
    ];
}

function sendValue(node, value) {
    node.receive({ value });
}

describe("alarm-service integration", function () {
    this.timeout(10000);

    afterEach(function (done) {
        helper.unload().then(() => done()).catch(done);
    });

    it("should not emit before hysteresis time elapses", function (done) {
        const flow = buildServiceFlow({ hysteresisTime: "0.16" });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const collector = helper.getNode("collector");
            const out = helper.getNode("out");

            sendValue(collector, 55);

            await expectNoMessage(out, 120);

            const msg = await waitForMessage(out, 200);
            assert.strictEqual(msg.status.state, "active");
            assert.strictEqual(msg.alarm.state, true);
            done();
        });
    });

    it("should emit one active message for repeated above-threshold updates", function (done) {
        const flow = buildServiceFlow({ hysteresisTime: "0.1" });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const collector = helper.getNode("collector");
            const out = helper.getNode("out");

            sendValue(collector, 55);
            const activeMsg = await waitForMessage(out, 250);
            assert.strictEqual(activeMsg.status.state, "active");

            sendValue(collector, 58);
            sendValue(collector, 61);
            sendValue(collector, 57);

            await expectNoMessage(out, 180);
            done();
        });
    });

    it("should not emit a clear message when the value briefly dips below the band", function (done) {
        const flow = buildServiceFlow({ hysteresisTime: "0.14", compareMode: "high-only", hysteresisMagnitude: "0" });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const collector = helper.getNode("collector");
            const out = helper.getNode("out");

            sendValue(collector, 55);
            const activeMsg = await waitForMessage(out, 250);
            assert.strictEqual(activeMsg.status.state, "active");

            sendValue(collector, 45);
            await wait(60);
            sendValue(collector, 56);

            await expectNoMessage(out, 220);
            done();
        });
    });

    it("should emit active then cleared when both transitions persist long enough", function (done) {
        const flow = buildServiceFlow({ hysteresisTime: "0.1", compareMode: "high-only" });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const collector = helper.getNode("collector");
            const out = helper.getNode("out");

            sendValue(collector, 55);
            const activeMsg = await waitForMessage(out, 250);
            assert.strictEqual(activeMsg.status.state, "active");
            assert.strictEqual(activeMsg.activeAlarmCount, 1);
            assert.strictEqual(activeMsg.alarm.message, "The attic humidity is high/low");

            sendValue(collector, 40);
            const clearedMsg = await waitForMessage(out, 250);
            assert.strictEqual(clearedMsg.status.state, "cleared");
            assert.strictEqual(clearedMsg.alarm.state, false);
            assert.strictEqual(clearedMsg.activeAlarmCount, 0);
            assert.strictEqual(clearedMsg.alarm.message, "The attic humidity is normal again");
            done();
        });
    });

    it("should activate from a single stale sample once hysteresis time expires", function (done) {
        const flow = buildServiceFlow({ hysteresisTime: "0.12", compareMode: "high-only" });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const collector = helper.getNode("collector");
            const out = helper.getNode("out");

            sendValue(collector, 55);

            const activeMsg = await waitForMessage(out, 250);
            assert.strictEqual(activeMsg.status.state, "active");
            assert.strictEqual(activeMsg.alarm.value, 55);

            sendValue(collector, 40);
            const clearedMsg = await waitForMessage(out, 250);
            assert.strictEqual(clearedMsg.status.state, "cleared");
            done();
        });
    });

    it("should track collectors sharing a topic as separate active alarms", function (done) {
        const flow = buildServiceFlow();
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";
            const baseEvent = {
                topic: "Alarms_Shared",
                priority: "high",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            };

            let message = waitForMessage(out);
            helper._RED.events.emit(eventName, { ...baseEvent, nodeId: "alarm-1", state: true });
            await message;

            message = waitForMessage(out);
            helper._RED.events.emit(eventName, { ...baseEvent, nodeId: "alarm-2", state: true });
            const second = await message;
            assert.strictEqual(second.activeAlarmCount, 2);
            assert.strictEqual(service.activeAlarms.size, 2);

            message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                ...baseEvent,
                nodeId: "alarm-1",
                state: false,
                transition: "true → false"
            });
            const cleared = await message;
            assert.strictEqual(cleared.activeAlarmCount, 1);
            // The cleared record stays in the map (state=false) until pruned
            // by the sweep after the "recently cleared" window — the GUI
            // shows recently-cleared alarms, so retention is intentional.
            assert.strictEqual(service.activeAlarms.size, 2);
            done();
        });
    });

    it("should apply topic and priority filters", function (done) {
        const flow = buildServiceFlow({}, {
            filterTopic: "Alarms_HVAC",
            filterPriority: "urgent"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";
            const baseEvent = {
                nodeId: "alarm-1",
                state: true,
                timestamp: new Date().toISOString(),
                transition: "false → true"
            };

            helper._RED.events.emit(eventName, { ...baseEvent, topic: "Alarms_Other", priority: "urgent" });
            helper._RED.events.emit(eventName, { ...baseEvent, topic: "Alarms_HVAC", priority: "normal" });
            await expectNoMessage(out, 50);
            assert.strictEqual(service.activeAlarms.size, 0);

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, { ...baseEvent, topic: "Alarms_HVAC", priority: "urgent" });
            const accepted = await message;
            assert.strictEqual(accepted.activeAlarmCount, 1);
            done();
        });
    });

    it("should query all independently active alarm records", function (done) {
        const flow = buildServiceFlow();
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";
            const baseEvent = {
                topic: "Alarms_Shared",
                priority: "high",
                state: true,
                timestamp: new Date().toISOString(),
                transition: "false → true"
            };

            let message = waitForMessage(out);
            helper._RED.events.emit(eventName, { ...baseEvent, nodeId: "alarm-1" });
            await message;
            message = waitForMessage(out);
            helper._RED.events.emit(eventName, { ...baseEvent, nodeId: "alarm-2" });
            await message;

            message = waitForMessage(out);
            service.receive({ context: "getStatus" });
            const status = await message;
            assert.strictEqual(status.activeCount, 2);
            assert.deepStrictEqual(status.payload.map(alarm => alarm.nodeId).sort(), ["alarm-1", "alarm-2"]);
            done();
        });
    });

    // ------------------------------------------------------------------
    // Phase B: notification delivery + gating
    // ------------------------------------------------------------------

    it("should deliver via apprise CLI on trigger (fallback targets)", async function () {
        const { calls, stub } = spawnStub(0);
        const flow = buildServiceFlow({}, {
            deliveryMode: "apprise",
            appriseTargets: "ntfy://ntfy.sh/test-topic"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            service._spawn = stub;  // test seam: capture CLI invocations
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Deliver",
                nodeId: "n1",
                priority: "high",
                state: true,
                title: "Humidity high",
                message: "The attic is damp",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;
            // Let the deferred setImmediate close events fire.
            await wait(50);

            assert.strictEqual(calls.length, 1);
            const { cmd, args } = calls[0];
            assert.strictEqual(cmd, "apprise");
            assert.deepStrictEqual(args, [
                "--title", "Humidity high",
                "--body", "Humidity high\nThe attic is damp",
                "--notification-type", "warning",
                "ntfy://ntfy.sh/test-topic"
            ]);
            done();
        });
    });

    it("should deliver to roster tier-1 targets instead of fallback", async function () {
        const { calls, stub } = spawnStub(0);
        const flow = buildServiceFlow({}, {
            deliveryMode: "apprise",
            appriseTargets: "ntfy://ntfy.sh/fallback"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            service._spawn = stub;
            const registry = helper.getNode("ac1");
            registry.setRoster([
                { id: "alice", name: "Alice", tier: 1, targets: ["ntfy://ntfy.sh/alice"] }
            ]);
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Roster",
                nodeId: "n1",
                priority: "urgent",
                state: true,
                title: "Furnace lockout",
                message: "Hard lockout",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;
            await wait(50);

            assert.strictEqual(calls.length, 1);
            assert.deepStrictEqual(calls[0].args, [
                "--title", "Furnace lockout",
                "--body", "Furnace lockout\nHard lockout",
                "--notification-type", "failure",
                "ntfy://ntfy.sh/alice"
            ]);
            done();
        });
    });

    it("should retry once on CLI failure then give up", async function () {
        // First invocation fails (exit 1), second succeeds.
        const calls = [];
        let invocation = 0;
        const stub = function(cmd, args) {
            const child = fakeChild();
            calls.push({ cmd, args, child });
            invocation += 1;
            const code = invocation === 1 ? 1 : 0;
            setImmediate(() => {
                child.stderr.emit("data", Buffer.from("boom"));
                child.emit("close", code);
            });
            return child;
        };
        const flow = buildServiceFlow({}, {
            deliveryMode: "apprise",
            appriseTargets: "ntfy://ntfy.sh/test-topic"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            service._spawn = stub;
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Retry",
                nodeId: "n1",
                priority: "normal",
                state: true,
                title: "Retry test",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;

            // Retry is scheduled on the real clock (APPRICE_RETRY_DELAY_MS
            // = 5s). Wait past it.
            await wait(5600);

            assert.strictEqual(calls.length, 2);
            // Both attempts carry the same payload.
            assert.deepStrictEqual(calls[0].args, calls[1].args);
            done();
        });
    });

    it("should suppress delivery when the gate rate-limits, but keep relaying", async function () {
        const { calls, stub } = spawnStub(0);
        const flow = buildServiceFlow({}, {
            deliveryMode: "apprise",
            appriseTargets: "ntfy://ntfy.sh/test-topic",
            // 2 per 5-minute window; 3rd trigger gets coalesced.
            rateLimitMax: "2",
            rateLimitWindowMs: "300000",
            stormCount: "100",
            stormWindowMs: "60000"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            service._spawn = stub;
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";
            const baseEvent = {
                topic: "Alarms_Gate",
                priority: "normal",
                state: true,
                timestamp: new Date().toISOString(),
                transition: "false → true"
            };

            // Trigger 3 distinct alarms on the same topic.
            for (const nodeId of ["a", "b", "c"]) {
                const message = waitForMessage(out);
                helper._RED.events.emit(eventName, { ...baseEvent, nodeId, title: `Alarm ${nodeId}` });
                const relayed = await message;
                // Relay fidelity: every transition is relayed regardless of gate.
                assert.strictEqual(relayed.status.state, "active");
            }
            await wait(50);

            // Only the first 2 triggered deliveries; the 3rd was rate-limited.
            assert.strictEqual(calls.length, 2);
            const deliveredTitles = calls.map(c => c.args[1]);
            assert.ok(deliveredTitles.includes("Alarm a"));
            assert.ok(deliveredTitles.includes("Alarm b"));
            assert.ok(!deliveredTitles.includes("Alarm c"));
            done();
        });
    });

    it("should emit plans on output 2 in direct mode (no CLI spawn)", async function () {
        const { calls, stub } = spawnStub(0);
        const flow = buildServiceFlow({}, {
            deliveryMode: "direct",
            appriseTargets: "ntfy://ntfy.sh/test-topic"
        });
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], flow, async function () {
            const service = helper.getNode("svc");
            service._spawn = stub;  // must NOT be called in direct mode
            const notifyOut = helper.getNode("notifyOut");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Direct",
                nodeId: "n1",
                priority: "high",
                state: true,
                title: "Direct mode",
                message: "plans go to output 2",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;

            // In direct mode with no roster, the fallback targets do not
            // apply (apprise-only) — but the plan is still built when
            // targets exist. Set a roster so a plan is produced.
            const registry = helper.getNode("ac1");
            registry.setRoster([
                { id: "bob", name: "Bob", tier: 1, targets: ["ntfy://ntfy.sh/bob"] }
            ]);

            const notifyMessage = waitForMessage(notifyOut);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Direct2",
                nodeId: "n2",
                priority: "high",
                state: true,
                title: "Direct mode 2",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            const notifyMsg = await notifyMessage;
            assert.ok(notifyMsg.notify, "expected a notify plan on output 2");
            assert.strictEqual(notifyMsg.notify.title, "Direct mode 2");
            assert.deepStrictEqual(notifyMsg.notify.targets, ["ntfy://ntfy.sh/bob"]);
            assert.strictEqual(calls.length, 0, "direct mode must not spawn the CLI");

            // Output-routing contract: plans land ONLY on output 2. The
            // alarm relay for the same event must have arrived on output 1
            // with the relay shape (no .notify field), and no plan-shaped
            // message may appear on output 1.
            const relayMsg = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Direct3",
                nodeId: "n3",
                priority: "high",
                state: true,
                title: "Direct mode 3",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            const relayed = await relayMsg;
            assert.strictEqual(relayed.notify, undefined,
                "output 1 must not carry notify plans");
            assert.strictEqual(relayed.status.state, "active");
            assert.strictEqual(relayed.alarm.title, "Direct mode 3");
            done();
        });
    });

    // ------------------------------------------------------------------
    // Command handling: escalation saves, silence edge cases, clearAll
    // ------------------------------------------------------------------

    it("should route escalation commands to the master", async function () {
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], buildServiceFlow(), async function () {
            const service = helper.getNode("svc");
            const registry = helper.getNode("ac1");
            const out = helper.getNode("out");

            // Consume the trigger relay, then drive the command.
            const message = waitForMessage(out);
            helper._RED.events.emit("bldgblocks:alarms:state-change", {
                topic: "Alarms_Esc",
                nodeId: "n1",
                priority: "normal",
                state: true,
                title: "Escalation test",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;

            service.receive({
                context: "escalation",
                escalation: { urgent: [{ tier: 1, afterMs: 0 }, { tier: 2, afterMs: 600000 }] }
            });

            const esc = registry.getEscalation();
            assert.strictEqual(esc.urgent.length, 2);
            assert.strictEqual(esc.urgent[1].tier, 2);
            // Other priorities keep defaults.
            assert.ok(Array.isArray(esc.high));
        });
    });

    it("should silence a known alarm and warn on an unknown key", async function () {
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], buildServiceFlow(), async function () {
            const service = helper.getNode("svc");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_Silence",
                nodeId: "n1",
                priority: "normal",
                state: true,
                title: "Silence test",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;

            // Silence the known alarm for 30 minutes.
            service.receive({ context: "silence", alarmKey: "Alarms_Silence:n1", minutes: 30 });
            // Silence an unknown key — must warn, not throw.
            service.receive({ context: "silence", alarmKey: "Alarms_Silence:missing", minutes: 30 });
            // Silence with missing minutes on a known key — must not warn "unknown".
            service.receive({ context: "silence", alarmKey: "Alarms_Silence:n1" });

            // The node stays healthy: a getStatus round-trip still works.
            const statusMsg = waitForMessage(out);
            service.receive({ context: "getStatus" });
            const status = await statusMsg;
            assert.strictEqual(status.activeCount, 1);
        });
    });

    it("should honor a GUI silence set via the registry (issue 1 sync)", async function () {
        // The clock is a module-level singleton shared with the loaded
        // nodes (see docs/CLOCK.md) — drive it via the test-helpers RED.
        const clock = require("../nodes/utils")(RED).clock;
        clock.startSimulation(1000000);
        try {
            helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], buildServiceFlow(), async function () {
                const service = helper.getNode("svc");
                const registry = helper.getNode("ac1");
                const out = helper.getNode("out");
                const eventName = "bldgblocks:alarms:state-change";

                const message = waitForMessage(out);
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_Sync",
                    nodeId: "n1",
                    priority: "normal",
                    state: true,
                    title: "Sync test",
                    timestamp: new Date().toISOString(),
                    transition: "false → true"
                });
                await message;

                // Simulate the dashboard widget silencing the alarm: the GUI
                // writes to the registry's shared silence state.
                registry.setSilence("Alarms_Sync:n1", 30);

                // Advance past the 15s sweep so the service adopts the
                // registry silence into its local records.
                clock.advance(15 * 1000);
                const record = service.activeAlarms.get("Alarms_Sync:n1");
                assert.ok(record.silencedUntil > 0,
                    "service must adopt the registry silence on sweep");

                // A re-trigger clears the shared silence (fresh episode).
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_Sync",
                    nodeId: "n1",
                    priority: "normal",
                    state: false,
                    title: "Sync test",
                    timestamp: new Date().toISOString(),
                    transition: "true → false"
                });
                assert.strictEqual(registry.getSilences().has("Alarms_Sync:n1"), false);

                // Service-side silence command mirrors into the registry.
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_Sync",
                    nodeId: "n1",
                    priority: "normal",
                    state: true,
                    title: "Sync test",
                    timestamp: new Date().toISOString(),
                    transition: "false → true"
                });
                service.receive({ context: "silence", alarmKey: "Alarms_Sync:n1", minutes: 45 });
                assert.ok(registry.getSilences().get("Alarms_Sync:n1") > 0,
                    "service silence must mirror into registry");

                // Unsilence clears both sides.
                service.receive({ context: "unsilence", alarmKey: "Alarms_Sync:n1" });
                assert.strictEqual(registry.getSilences().has("Alarms_Sync:n1"), false);
            });
        } finally {
            clock.stopSimulation();
        }
    });

    it("should adopt a registry ack set by the GUI on sweep (issue 1 sync)", async function () {
        const clock = require("../nodes/utils")(RED).clock;
        clock.startSimulation(1000000);
        try {
            helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], buildServiceFlow(), async function () {
                const service = helper.getNode("svc");
                const registry = helper.getNode("ac1");
                const out = helper.getNode("out");
                const eventName = "bldgblocks:alarms:state-change";

                const message = waitForMessage(out);
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_AckSync",
                    nodeId: "n1",
                    priority: "normal",
                    state: true,
                    title: "Ack sync test",
                    timestamp: new Date().toISOString(),
                    transition: "false → true"
                });
                await message;

                // Simulate the GUI acking: the widget writes the persisted
                // ack to the registry.
                registry.recordAck("Alarms_AckSync:n1", "gui-operator");

                // On the next sweep the service adopts the ack, which stops
                // escalation for the episode.
                clock.advance(15 * 1000);
                const record = service.activeAlarms.get("Alarms_AckSync:n1");
                assert.strictEqual(record.acknowledged, true);
                assert.strictEqual(record.ackBy, "gui-operator");

                // A fresh trigger clears the persisted ack (stale-ack rule).
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_AckSync",
                    nodeId: "n1",
                    priority: "normal",
                    state: false,
                    title: "Ack sync test",
                    timestamp: new Date().toISOString(),
                    transition: "true → false"
                });
                helper._RED.events.emit(eventName, {
                    topic: "Alarms_AckSync",
                    nodeId: "n1",
                    priority: "normal",
                    state: true,
                    title: "Ack sync test",
                    timestamp: new Date().toISOString(),
                    transition: "false → true"
                });
                assert.strictEqual(registry.getPersistedAcks().has("Alarms_AckSync:n1"), false);
                assert.strictEqual(service.activeAlarms.get("Alarms_AckSync:n1").acknowledged, false);
            });
        } finally {
            clock.stopSimulation();
        }
    });

    it("clearAll should drop master persisted acks too", async function () {
        helper.load([alarmConfigNode, alarmCollectorNode, alarmServiceNode], buildServiceFlow(), async function () {
            const service = helper.getNode("svc");
            const registry = helper.getNode("ac1");
            const out = helper.getNode("out");
            const eventName = "bldgblocks:alarms:state-change";

            const message = waitForMessage(out);
            helper._RED.events.emit(eventName, {
                topic: "Alarms_ClearAll",
                nodeId: "n1",
                priority: "normal",
                state: true,
                title: "Clear all test",
                timestamp: new Date().toISOString(),
                transition: "false → true"
            });
            await message;

            // Ack the alarm so the master persists an ack record.
            service.receive({ context: "ack", alarmKey: "Alarms_ClearAll:n1", user: "tester" });
            assert.strictEqual(registry.getPersistedAcks().size, 1);

            // clearAll must clear both service state AND master acks.
            service.receive({ context: "clearAll", payload: true });
            assert.strictEqual(registry.getPersistedAcks().size, 0);
        });
    });
});