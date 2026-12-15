/**
 * ui-bb-alarm-center widget node tests.
 *
 * Fake-Node-RED harness (scheduler package pattern): no full runtime —
 * RED.nodes.createNode/getNode/registerType plus RED.events are stubbed,
 * the ui-group is a stub exposing getBase()/register(), and the
 * alarm-config master is a stub exposing the master-state API.
 *
 * Time is driven through the shared utils.clock simulated mode so the
 * 15s refresh timer, silence expiry, and the recently-cleared window are
 * all deterministic.
 */
const assert = require("assert");
const EventEmitter = require("events");
const alarmCenterNode = require("../nodes/ui-bb-alarm-center");
const utils = require("../nodes/utils")(require("/usr/lib/node_modules/node-red/lib/red.js"));

const SIM_START = 1000000;

function createHarness(options) {
    const opts = options || {};
    const warnings = [];
    const statuses = [];
    const storeSets = [];
    const listeners = new Map(); // event -> Set of fns
    const nodes = new Map();
    let widgetCtor = null;
    let node = null;
    let evts = null;
    let registered = false;

    // --- ui-group stub (scheduler pattern) ---
    const group = {
        id: "group1",
        getBase: () => ({
            id: "base1",
            stores: {
                state: {
                    set(base, n, group_, key, value) {
                        storeSets.push({ node: n, key, value });
                    }
                }
            }
        }),
        register(n, config, e) {
            registered = true;
            evts = e;
        }
    };
    nodes.set("group1", group);

    // --- alarm-config master stub ---
    const alarmCore = require("../lib/alarm-core");
    const master = {
        id: "master1",
        ackRecords: new Map(),
        roster: [],
        prefs: {},
        alarms: new Map(),
        escalation: JSON.parse(JSON.stringify(alarmCore.DEFAULT_ESCALATION)),
        getPersistedAcks() { return this.ackRecords; },
        getAll() {
            const arr = [];
            for (const [nodeId, meta] of this.alarms.entries()) {
                arr.push(Object.assign({ nodeId }, meta));
            }
            return arr;
        },
        recordAck(key, user) {
            this.ackRecords.set(key, { acknowledged: true, ackBy: user, ackAt: utils.clock.now() });
            return true;
        },
        silenceRecords: new Map(),
        getSilences() { return this.silenceRecords; },
        setSilence(key, minutes) {
            const mins = Number(minutes);
            if (!isFinite(mins) || mins <= 0) {
                this.silenceRecords.delete(key);
                return null;
            }
            const until = utils.clock.now() + mins * 60 * 1000;
            this.silenceRecords.set(key, until);
            return until;
        },
        clearSilence(key) { return this.silenceRecords.delete(key); },
        setRoster(roster) { this.roster = alarmCore.normalizeRoster(roster); return this.roster; },
        getRoster() { return this.roster; },
        setPrefs(prefs) { this.prefs = alarmCore.normalizePrefs(prefs); return this.prefs; },
        getPrefs() { return this.prefs; },
        setEscalation(policy) {
            this.escalation = Object.assign(
                JSON.parse(JSON.stringify(alarmCore.DEFAULT_ESCALATION)),
                policy
            );
            return this.escalation;
        },
        getEscalation() { return this.escalation; }
    };
    if (opts.withMaster !== false) {
        nodes.set("master1", master);
    }

    const sentMsgs = [];

    const RED = {
        settings: { userDir: "/tmp" },
        events: {
            on(event, fn) {
                if (!listeners.has(event)) listeners.set(event, new Set());
                listeners.get(event).add(fn);
            },
            off(event, fn) {
                if (listeners.has(event)) listeners.get(event).delete(fn);
            },
            emit(event, data) {
                if (listeners.has(event)) {
                    for (const fn of listeners.get(event)) fn(data);
                }
            }
        },
        nodes: {
            createNode(self, config) {
                const emitter = new EventEmitter();
                self.id = config.id;
                self.on = emitter.on.bind(emitter);
                self.emit = emitter.emit.bind(emitter);
                self.warn = (msg) => warnings.push(msg);
                self.status = (s) => statuses.push(s);
                self.send = (msgs) => {
                    for (const m of (Array.isArray(msgs) ? msgs : [msgs])) {
                        if (m) sentMsgs.push(m);
                    }
                };
            },
            getNode(id) {
                return nodes.get(id) || null;
            },
            registerType(type, ctor) {
                if (type === "ui-bb-alarm-center") widgetCtor = ctor;
            }
        }
    };

    alarmCenterNode(RED);
    assert.strictEqual(typeof widgetCtor, "function", "widget type must be registered");

    const config = Object.assign({
        id: "w1",
        group: opts.noGroup ? null : "group1",
        alarmConfig: opts.withMaster === false ? "" : "master1",
        user: opts.user || "operator1",
        label: "Test Center"
    }, opts.config || {});
    node = new widgetCtor(config);
    nodes.set(config.id, node);

    return {
        node,
        warnings,
        statuses,
        storeSets,
        sentMsgs,
        master,
        registered: () => registered,
        evts: () => evts,
        emitAlarm: (event) => RED.events.emit("bldgblocks:alarms:state-change", event),
        // Latest value written to a store key.
        storeValue: (key) => {
            for (let i = storeSets.length - 1; i >= 0; i--) {
                if (storeSets[i].key === key) return storeSets[i].value;
            }
            return undefined;
        },
        close: () => new Promise(resolve => node.emit("close", resolve))
    };
}

function alarmEvent(overrides) {
    return Object.assign({
        nodeId: "n1",
        topic: "Alarms_HVAC",
        priority: "urgent",
        title: "Furnace limit trip",
        message: "Limit exceeded",
        value: 120,
        state: true,
        timestamp: Date.now()
    }, overrides || {});
}

describe("ui-bb-alarm-center widget node", function() {
    let h;

    beforeEach(function() {
        utils.clock.startSimulation(SIM_START);
    });

    afterEach(async function() {
        if (h) {
            await h.close();
            h = null;
        }
        utils.clock.stopSimulation();
    });

    it("registers with the ui-group and publishes initial state", function() {
        h = createHarness();
        assert.strictEqual(h.registered(), true);
        assert.deepStrictEqual(h.storeValue("alarms"), []);
        assert.strictEqual(h.storeValue("hasMaster"), true);
        assert.strictEqual(h.storeValue("user"), "operator1");
        assert.ok(h.evts().beforeSend, "beforeSend must be wired");
        assert.strictEqual(h.evts().onAction, true);
    });

    it("warns and skips registration without a ui-group", function() {
        h = createHarness({ noGroup: true });
        assert.strictEqual(h.registered(), false);
        assert.ok(h.warnings.some(w => /No ui-group/.test(w)));
    });

    it("publishes registered collector topics for the GUI dropdown", function() {
        h = createHarness();
        // Empty registry -> empty topics list.
        assert.deepStrictEqual(h.storeValue("topics"), []);
        // Collectors register on the master with their topic fields.
        h.master.alarms.set("c1", { topic: "Alarms_HVAC", name: "supply" });
        h.master.alarms.set("c2", { topic: "Alarms_Default", name: "test" });
        h.master.alarms.set("c3", { topic: "Alarms_HVAC", name: "dup" });
        h.emitAlarm(alarmEvent());
        const topics = h.storeValue("topics");
        // De-duplicated and sorted.
        assert.deepStrictEqual(topics, ["Alarms_Default", "Alarms_HVAC"]);
    });

    it("tracks live alarms from the event bus and publishes them", function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());
        const alarms = h.storeValue("alarms");
        assert.strictEqual(alarms.length, 1);
        assert.strictEqual(alarms[0].alarmKey, "Alarms_HVAC:n1");
        assert.strictEqual(alarms[0].state, true);
        assert.strictEqual(alarms[0].acknowledged, false);
        assert.strictEqual(alarms[0].priority, "urgent");
    });

    it("sorts active alarms urgent-first, oldest-first within priority", function() {
        h = createHarness();
        h.emitAlarm(alarmEvent({ topic: "T_later", priority: "normal", nodeId: "n2" }));
        utils.clock.advance(1000);
        h.emitAlarm(alarmEvent({ topic: "T_urgent", priority: "urgent", nodeId: "n3" }));
        utils.clock.advance(1000);
        h.emitAlarm(alarmEvent({ topic: "T_urgent2", priority: "urgent", nodeId: "n4" }));

        const alarms = h.storeValue("alarms");
        assert.deepStrictEqual(
            alarms.map(a => a.topic),
            ["T_urgent", "T_urgent2", "T_later"]
        );
    });

    it("acks via GUI save action and records on the master", async function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());

        const msg = { action: "save", context: "ack", alarmKey: "Alarms_HVAC:n1" };
        const result = await h.evts().beforeSend(msg);
        assert.strictEqual(result, msg, "beforeSend must pass the msg through");

        const alarms = h.storeValue("alarms");
        assert.strictEqual(alarms[0].acknowledged, true);
        assert.strictEqual(alarms[0].ackBy, "operator1");
        const persisted = h.master.ackRecords.get("Alarms_HVAC:n1");
        assert.ok(persisted && persisted.acknowledged);
        assert.strictEqual(persisted.ackBy, "operator1");
    });

    it("ack via wired input uses the same vocabulary", async function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());
        await h.evts().onInput({ context: "ack", alarmKey: "Alarms_HVAC:n1" });
        assert.strictEqual(h.storeValue("alarms")[0].acknowledged, true);
    });

    it("silence and unsilence round-trip through the widget", async function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());

        await h.evts().onInput({ context: "silence", alarmKey: "Alarms_HVAC:n1", minutes: 30 });
        let alarms = h.storeValue("alarms");
        assert.strictEqual(alarms[0].silencedUntil, SIM_START + 30 * 60 * 1000);

        await h.evts().onInput({ context: "unsilence", alarmKey: "Alarms_HVAC:n1" });
        alarms = h.storeValue("alarms");
        assert.strictEqual(alarms[0].silencedUntil, null);
    });

    it("refresh timer expires silences past their deadline", function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());
        h.node.liveAlarms.get("Alarms_HVAC:n1").silencedUntil = SIM_START + 60 * 1000;

        // 15s refresh timer: advance past the deadline.
        utils.clock.advance(90 * 1000);
        assert.strictEqual(h.node.liveAlarms.get("Alarms_HVAC:n1").silencedUntil, null);
        assert.strictEqual(h.storeValue("alarms")[0].silencedUntil, null);
    });

    it("keeps cleared alarms in the recent window, prunes after it", function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());
        h.emitAlarm(alarmEvent({ state: false }));

        // Within the 1h window: still listed (dimmed).
        utils.clock.advance(30 * 60 * 1000);
        assert.strictEqual(h.storeValue("alarms").length, 1);
        assert.strictEqual(h.storeValue("alarms")[0].state, false);

        // Past the window: pruned by the refresh timer.
        utils.clock.advance(40 * 60 * 1000);
        assert.strictEqual(h.storeValue("alarms").length, 0);
    });

    it("routes roster and prefs saves to the master", async function() {
        h = createHarness();
        await h.evts().onInput({
            context: "roster",
            payload: [
                { id: "m1", name: "Frank", tier: 1, targets: ["ntfy://topic1"] },
                { id: "m2", name: "Dana", tier: 2, targets: ["ntfy://topic2"] }
            ]
        });
        assert.strictEqual(h.master.getRoster().length, 2);
        assert.strictEqual(h.storeValue("roster").length, 2);

        await h.evts().onInput({
            context: "prefs",
            payload: {
                Alarms_HVAC: [
                    { name: "quiet hours", minPriority: "low" },
                    { name: "critical", minPriority: "urgent", escalateTier: 2, bypassQuietHours: true }
                ]
            }
        });
        const hvac = h.master.getPrefs().Alarms_HVAC;
        assert.strictEqual(hvac.length, 2);
        assert.deepStrictEqual(hvac[1], {
            name: "critical", match: "", minPriority: "urgent", escalateTier: 2,
            bypassQuietHours: true, ladder: null
        });
    });

    it("routes escalation saves merged over defaults", async function() {
        h = createHarness();
        await h.evts().onInput({
            context: "escalation",
            payload: {
                urgent: [
                    { tier: 1, afterMs: 0 },
                    { tier: 2, afterMs: 10 * 60 * 1000 }
                ]
            }
        });
        const esc = h.master.getEscalation();
        assert.strictEqual(esc.urgent.length, 2);
        assert.strictEqual(esc.urgent[1].tier, 2);
        // Other priorities keep defaults.
        assert.ok(Array.isArray(esc.high));
    });

    it("warns on unknown or malformed commands without throwing", async function() {
        h = createHarness();
        await h.evts().onInput({ context: "bogus" });
        await h.evts().onInput({ context: "ack" }); // missing alarmKey
        await h.evts().onInput({ context: "silence" }); // missing alarmKey
        assert.ok(h.warnings.some(w => /unknown command/.test(w)));
        assert.ok(h.warnings.some(w => /missing alarmKey/.test(w)));
    });

    it("warns when master commands arrive without a registry", async function() {
        h = createHarness({ withMaster: false });
        assert.strictEqual(h.storeValue("hasMaster"), false);
        await h.evts().onInput({ context: "roster", payload: [] });
        assert.ok(h.warnings.some(w => /no alarm registry/.test(w)));
        // Live alarm tracking still works without the master.
        h.emitAlarm(alarmEvent());
        assert.strictEqual(h.storeValue("alarms").length, 1);
    });

    it("ignores stale persisted acks from the master on fresh episodes", function() {
        h = createHarness();
        h.master.ackRecords.set("Alarms_HVAC:n1", {
            acknowledged: true,
            ackBy: "previous-shift",
            ackAt: SIM_START - 5000
        });
        h.emitAlarm(alarmEvent());
        const alarms = h.storeValue("alarms");
        // A stale persisted ack from a previous episode must NOT mark the
        // fresh episode as acknowledged.
        assert.strictEqual(alarms[0].acknowledged, false);
        assert.strictEqual(alarms[0].ackBy, null);
        // Live acks still work and are reported.
        h.evts().onInput({ context: "ack", alarmKey: "Alarms_HVAC:n1" });
        const acked = h.storeValue("alarms");
        assert.strictEqual(acked[0].acknowledged, true);
    });

    it("updates node status from the active alarm set", function() {
        h = createHarness();
        // Status refresh happens on the 15s timer (and on commands), not on
        // every event-bus publish — advance to trigger it.
        h.emitAlarm(alarmEvent());
        utils.clock.advance(15 * 1000);
        let last = h.statuses[h.statuses.length - 1];
        assert.strictEqual(last.fill, "red");

        // Ack it via a wired command -> warn status (commands refresh status).
        h.evts().onInput({ context: "ack", alarmKey: "Alarms_HVAC:n1" });
        last = h.statuses[h.statuses.length - 1];
        assert.strictEqual(last.fill, "yellow");

        // Clear it -> OK status on the next refresh.
        h.emitAlarm(alarmEvent({ state: false }));
        utils.clock.advance(15 * 1000);
        last = h.statuses[h.statuses.length - 1];
        assert.strictEqual(last.fill, "green");
    });

    it("cleans up listeners and timers on close", async function() {
        h = createHarness();
        h.emitAlarm(alarmEvent());
        await h.close();
        // Listener removed: emitting again must not throw or republish.
        const countBefore = h.storeSets.length;
        h.emitAlarm(alarmEvent({ topic: "T_after_close" }));
        assert.strictEqual(h.storeSets.length, countBefore);
        h = null; // already closed; afterEach must not double-close
    });

    describe("output port", function() {
        it("emits the alarm view on trigger", function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            const msg = h.sentMsgs[h.sentMsgs.length - 1];
            assert.ok(Array.isArray(msg.payload));
            assert.strictEqual(msg.payload.length, 1);
            assert.strictEqual(msg.payload[0].alarmKey, "Alarms_HVAC:n1");
            assert.strictEqual(msg.activeCount, 1);
            assert.strictEqual(msg.unackedCount, 1);
            assert.ok(typeof msg.timestamp === "string" && msg.timestamp.length > 0);
            // Trigger transitions carry the event's alarm key (documented
            // output contract).
            assert.strictEqual(msg.alarmKey, "Alarms_HVAC:n1");
        });

        it("emits on clear with zero active and carries the alarmKey", function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            h.emitAlarm(alarmEvent({ state: false }));
            const msg = h.sentMsgs[h.sentMsgs.length - 1];
            assert.strictEqual(msg.activeCount, 0);
            assert.strictEqual(msg.unackedCount, 0);
            assert.strictEqual(msg.alarmKey, "Alarms_HVAC:n1");
        });

        it("does not carry alarmKey on duplicate (no-transition) events", function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            h.sentMsgs.length = 0;
            // Same active event again: no transition → no alarmKey.
            h.emitAlarm(alarmEvent({ value: 130 }));
            assert.strictEqual(h.sentMsgs.length, 1);
            assert.strictEqual(h.sentMsgs[0].alarmKey, undefined);
        });

        it("emits on 15s refresh without alarmKey", function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            h.sentMsgs.length = 0;
            utils.clock.advance(15 * 1000);
            assert.strictEqual(h.sentMsgs.length, 1);
            assert.strictEqual(h.sentMsgs[0].alarmKey, undefined);
            assert.strictEqual(h.sentMsgs[0].activeCount, 1);
        });

        it("emits on the output port without a dashboard group", function() {
            h = createHarness({ noGroup: true });
            h.emitAlarm(alarmEvent());
            const msg = h.sentMsgs[h.sentMsgs.length - 1];
            assert.strictEqual(msg.activeCount, 1);
            assert.strictEqual(msg.alarmKey, "Alarms_HVAC:n1");
            // No store publishes happened (no group/base).
            assert.strictEqual(h.storeSets.length, 0);
        });

        it("carries alarmKey on ack commands", async function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            h.sentMsgs.length = 0;
            await h.evts().onInput({ context: "ack", alarmKey: "Alarms_HVAC:n1" });
            // Exactly ONE emission per command, with the command context.
            assert.strictEqual(h.sentMsgs.length, 1);
            const msg = h.sentMsgs[0];
            assert.strictEqual(msg.alarmKey, "Alarms_HVAC:n1");
            assert.strictEqual(msg.payload[0].acknowledged, true);
            assert.strictEqual(msg.unackedCount, 0);
        });

        it("carries alarmKey on silence and unsilence commands", async function() {
            h = createHarness();
            h.emitAlarm(alarmEvent());
            h.sentMsgs.length = 0;
            await h.evts().onInput({ context: "silence", alarmKey: "Alarms_HVAC:n1", minutes: 30 });
            assert.strictEqual(h.sentMsgs.length, 1);
            assert.strictEqual(h.sentMsgs[0].alarmKey, "Alarms_HVAC:n1");
            assert.strictEqual(h.sentMsgs[0].payload[0].silencedUntil, SIM_START + 30 * 60 * 1000);
            // The silence is mirrored into the registry's shared state so
            // alarm-service nodes honor it.
            assert.strictEqual(
                h.master.getSilences().get("Alarms_HVAC:n1"),
                SIM_START + 30 * 60 * 1000
            );

            h.sentMsgs.length = 0;
            await h.evts().onInput({ context: "unsilence", alarmKey: "Alarms_HVAC:n1" });
            assert.strictEqual(h.sentMsgs.length, 1);
            assert.strictEqual(h.sentMsgs[0].alarmKey, "Alarms_HVAC:n1");
            assert.strictEqual(h.sentMsgs[0].payload[0].silencedUntil, null);
            assert.strictEqual(h.master.getSilences().has("Alarms_HVAC:n1"), false);
        });

        it("emits on roster saves without alarmKey", async function() {
            h = createHarness();
            h.sentMsgs.length = 0;
            await h.evts().onInput({
                context: "roster",
                payload: [{ id: "m1", name: "Frank", tier: 1, targets: ["ntfy://t"] }]
            });
            assert.strictEqual(h.sentMsgs.length, 1);
            assert.strictEqual(h.sentMsgs[0].alarmKey, undefined);
            assert.strictEqual(h.sentMsgs[0].activeCount, 0);
        });

        it("does not emit on unknown commands", async function() {
            h = createHarness();
            h.sentMsgs.length = 0;
            await h.evts().onInput({ context: "bogus" });
            assert.strictEqual(h.sentMsgs.length, 0);
        });
    });
});