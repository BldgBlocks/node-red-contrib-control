// =========================================================================
// ui-bb-alarm-center — Dashboard 2.0 widget for the Alarm Control Center.
//
// Per the Alarm Control Center plan (.working/ALARM_GUI_PLAN.html), this
// mirrors the scheduler package's widget architecture:
//   - thin node: registers with a ui-group, syncs state via
//     base.stores.state.set(), receives GUI actions via beforeSend /
//     msg.action === 'save'
//   - all state lives on the alarm-config MASTER node (acks, roster,
//     prefs, escalation); this widget is a pure view + command router
//   - frontend shipped as resources/ui-bb-alarm-center.umd.js declared
//     in package.json under node-red-dashboard-2.widgets
//
// Three panels (rendered by the UMD frontend):
//   1. Active Alarms — list w/ ack / silence / unsilence buttons
//   2. Notification Rules — per-topic adaptive-sentence rules (keyword
//      match + priority floor + escalateTier / bypassQuietHours / ladder
//      overrides)
//   3. Roster & Escalation — people list + escalation ladder editor
//
// The widget listens to bldgblocks:alarms:state-change directly (same bus
// the alarm-service uses) so the GUI updates live without any flow
// wiring. Commands (ack/silence/roster/prefs/escalation) are routed to
// the master; after each command the state is re-published to the store
// so every open dashboard refreshes.
//
// Output (single port): the widget's view of the world, emitted on every
// state change (alarm trigger/clear, GUI command, 15s refresh):
//   msg.payload        — array of alarm records (same shape as the GUI's
//                        "alarms" store key: alarmKey, topic, priority,
//                        title, message, value, units, state,
//                        acknowledged, ackBy, ackAt, silencedUntil,
//                        triggeredAt, clearedAt). This is a SNAPSHOT of
//                        the full list (including recently-cleared alarms
//                        still inside the display window) — NOT a single
//                        transition. Consumers should diff against their
//                        previous snapshot if they need transitions.
//   msg.activeCount    — number of active (uncleared) alarms
//   msg.unackedCount   — number of active alarms not yet acknowledged
//   msg.alarmKey       — set when the emitting event concerned a single
//                        alarm: trigger/clear transitions and the
//                        ack/silence/unsilence commands. Absent on 15s
//                        refreshes, roster/prefs/escalation saves, and
//                        duplicate (no-transition) events.
//   msg.timestamp      — ISO timestamp of the emission
// The output port works with or without a dashboard group configured
// (the store publish is skipped without one; the emission is not).
// Wire the output to flows that react to alarms (logging, HVAC lockouts,
// annunciators) without needing a separate alarm-service.
// =========================================================================

module.exports = function(RED) {
    const utils = require("./utils")(RED);
    const alarmCore = require("../lib/alarm-core");

    function AlarmCenterWidgetNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.name = config.name || "alarm-center";
        node.label = config.label || "Alarm Control Center";
        node.masterId = config.alarmConfig || "";
        node.user = (config.user || "").trim() || "dashboard";

        // Recently-cleared display window (ms). Records cleared within this
        // window still show in panel 1 (dimmed) so the operator sees what
        // just happened. Mirrors alarm-core's prune window default.
        node.recentClearedMs = 60 * 60 * 1000;

        node._masterCache = null;
        node.alarmListener = null;
        node.refreshTimer = null;

        const group = config.group ? RED.nodes.getNode(config.group) : null;
        const base = group && typeof group.getBase === "function" ? group.getBase() : null;

        // ------------------------------------------------------------------
        // Master access (lazy — config refs may not resolve at construction)
        // ------------------------------------------------------------------
        function master() {
            if (node._masterCache) {
                return node._masterCache;
            }
            if (!node.masterId) {
                return null;
            }
            node._masterCache = RED.nodes.getNode(node.masterId) || null;
            return node._masterCache;
        }

        // ------------------------------------------------------------------
        // State publishing — the widget's view of the world, assembled from
        // the master + live event-bus observations.
        // ------------------------------------------------------------------

        /**
         * Build the alarm list for panel 1. Ack state comes from the live
         * event-bus records ONLY — the widget tracks live state itself via
         * the event bus (it does not depend on an alarm-service being wired
         * anywhere). Persisted acks from the master are deliberately NOT
         * merged in: a stale persisted ack from a previous episode must
         * never mark a fresh episode as acknowledged. The master clears
         * persisted acks on clear/trigger transitions, so live records are
         * the single source of truth here.
         */
        function buildAlarmList() {
            const now = utils.clock.now();
            const alarms = [];
            for (const record of node.liveAlarms.values()) {
                const lastEvent = record.lastEvent || {};
                alarms.push({
                    alarmKey: record.key,
                    topic: lastEvent.topic || "",
                    nodeId: lastEvent.nodeId || "",
                    priority: lastEvent.priority || "normal",
                    title: lastEvent.title || lastEvent.topic || "Alarm",
                    message: lastEvent.message || "",
                    value: lastEvent.value !== undefined ? lastEvent.value : null,
                    units: lastEvent.units || "",
                    state: record.state,
                    acknowledged: !!record.acknowledged,
                    ackBy: record.ackBy || null,
                    ackAt: record.ackAt || null,
                    silencedUntil: record.silencedUntil,
                    triggeredAt: record.triggeredAt,
                    clearedAt: record.clearedAt
                });
            }
            // Sort: active first (urgent → low, then oldest first), then
            // recently-cleared newest first.
            const rank = { urgent: 0, high: 1, normal: 2, low: 3 };
            alarms.sort((a, b) => {
                if (a.state !== b.state) {
                    return a.state ? -1 : 1;
                }
                if (a.state) {
                    const ra = rank[a.priority] !== undefined ? rank[a.priority] : 4;
                    const rb = rank[b.priority] !== undefined ? rank[b.priority] : 4;
                    if (ra !== rb) return ra - rb;
                    return a.triggeredAt - b.triggeredAt;
                }
                return (b.clearedAt || 0) - (a.clearedAt || 0);
            });
            // Drop cleared records older than the recent window.
            return alarms.filter(a =>
                a.state === true ||
                (a.clearedAt !== null && now - a.clearedAt <= node.recentClearedMs)
            );
        }

        function publishState(prebuiltAlarms, extra) {
            const m = master();
            const alarms = prebuiltAlarms || buildAlarmList();
            // The output port mirrors the alarm view even when no dashboard
            // group is configured (publishState below is store-only).
            if (!suppressEmit) {
                emitOutput(alarms, extra);
            }
            if (!base || !base.stores || !base.stores.state ||
                    typeof base.stores.state.set !== "function") {
                return;
            }
            base.stores.state.set(base, node, null, "alarms", alarms);
            base.stores.state.set(base, node, null, "roster", m ? m.getRoster() : []);
            base.stores.state.set(base, node, null, "prefs", m ? m.getPrefs() : {});
            base.stores.state.set(base, node, null, "escalation", m ? m.getEscalation() : alarmCore.DEFAULT_ESCALATION);
            base.stores.state.set(base, node, null, "user", node.user);
            base.stores.state.set(base, node, null, "hasMaster", !!m);
            base.stores.state.set(base, node, null, "lastSync", new Date(utils.clock.now()).toISOString());
            // Topics registered by collectors on the master — the GUI uses
            // these to offer real topic names instead of free text.
            const topics = [];
            if (m && typeof m.getAll === "function") {
                for (const entry of m.getAll()) {
                    if (entry && entry.topic && topics.indexOf(entry.topic) === -1) {
                        topics.push(entry.topic);
                    }
                }
            }
            topics.sort();
            base.stores.state.set(base, node, null, "topics", topics);
        }

        // Set by handleCommand() so a command produces exactly ONE output
        // message (with command context) instead of one per publishState.
        let suppressEmit = false;

        /**
         * Emit the current alarm view on the output port.
         * @param {Array}  alarms    alarm records (buildAlarmList shape)
         * @param {Object} [extra]   extra msg fields (e.g. { alarmKey })
         */
        function emitOutput(alarms, extra) {
            const active = alarms.filter(a => a.state === true);
            const unacked = active.filter(a => !a.acknowledged);
            const msg = {
                payload: alarms,
                activeCount: active.length,
                unackedCount: unacked.length,
                timestamp: new Date(utils.clock.now()).toISOString()
            };
            if (extra) {
                Object.assign(msg, extra);
            }
            node.send([msg]);
        }

        // ------------------------------------------------------------------
        // Live alarm tracking (event bus) — the widget keeps its own view
        // so it works even when no alarm-service is wired in the flow.
        // ------------------------------------------------------------------
        node.liveAlarms = new Map();

        node.alarmListener = function(eventData) {
            if (!eventData) {
                return;
            }
            const now = utils.clock.now();
            const { record, transition } = alarmCore.applyEvent(node.liveAlarms, eventData, now, null);
            if (record) {
                // Trigger/clear emissions carry the event's alarm key so
                // wired flows can correlate the snapshot with the event
                // (matches the documented output contract).
                const extra = (transition === "triggered" || transition === "cleared")
                    ? { alarmKey: record.key }
                    : null;
                publishState(null, extra);
            }
        };

        // ------------------------------------------------------------------
        // Command handling — GUI save messages and wired input share one
        // vocabulary (scheduler package pattern).
        // ------------------------------------------------------------------
        function handleCommand(msg) {
            const m = master();
            const now = utils.clock.now();
            const context = msg.context;
            // Commands that concern a single alarm carry its key through to
            // the output message so wired flows know what happened.
            let extra = null;

            switch (context) {
                case "ack": {
                    const key = msg.alarmKey;
                    if (!key) {
                        node.warn("ack: missing alarmKey");
                        return;
                    }
                    alarmCore.acknowledge(node.liveAlarms, key, node.user, now);
                    if (m) {
                        m.recordAck(key, node.user);
                        // A GUI ack also stops service escalation for the
                        // episode: mirror the ack into the registry's
                        // persisted acks (services adopt them on sweep).
                    }
                    extra = { alarmKey: key };
                    break;
                }

                case "silence": {
                    const key = msg.alarmKey;
                    const minutes = Number(msg.minutes) || 0;
                    if (!key) {
                        node.warn("silence: missing alarmKey");
                        return;
                    }
                    alarmCore.silence(node.liveAlarms, key, minutes, now);
                    // Mirror into the registry's shared silence state so
                    // alarm-service nodes honor GUI silences.
                    if (m && typeof m.setSilence === "function") {
                        m.setSilence(key, minutes);
                    }
                    extra = { alarmKey: key };
                    break;
                }

                case "unsilence": {
                    const key = msg.alarmKey;
                    if (!key) {
                        node.warn("unsilence: missing alarmKey");
                        return;
                    }
                    alarmCore.unsilence(node.liveAlarms, key);
                    if (m && typeof m.clearSilence === "function") {
                        m.clearSilence(key);
                    }
                    extra = { alarmKey: key };
                    break;
                }

                case "roster": {
                    if (!m) {
                        node.warn("roster: no alarm registry configured");
                        return;
                    }
                    const roster = Array.isArray(msg.payload) ? msg.payload : msg.roster;
                    m.setRoster(roster || []);
                    break;
                }

                case "prefs": {
                    if (!m) {
                        node.warn("prefs: no alarm registry configured");
                        return;
                    }
                    const prefs = msg.prefs || msg.payload;
                    m.setPrefs(prefs || {});
                    break;
                }

                case "escalation": {
                    if (!m) {
                        node.warn("escalation: no alarm registry configured");
                        return;
                    }
                    const policy = msg.escalation || msg.payload;
                    m.setEscalation(policy || {});
                    break;
                }

                default:
                    node.warn(`alarm-center: unknown command "${context}"`);
                    return;
            }

            // One emission per command, carrying the command context
            // (e.g. alarmKey) when the command concerned a single alarm.
            // Build the alarm list once and reuse it for the store publish,
            // the output emission, and the status refresh.
            const alarms = buildAlarmList();
            suppressEmit = true;
            try {
                publishState(alarms);
            } finally {
                suppressEmit = false;
            }
            emitOutput(alarms, extra);
            updateStatus(alarms);
        }

        function updateStatus(prebuiltAlarms) {
            const active = (prebuiltAlarms || buildAlarmList()).filter(a => a.state === true);
            const acked = active.filter(a => a.acknowledged);
            if (active.length === 0) {
                utils.setStatusOK(node, "no active alarms");
            } else if (acked.length === active.length) {
                utils.setStatusWarn(node, `${active.length} active (all acknowledged)`);
            } else {
                utils.setStatusError(node, `${active.length - acked.length} unacknowledged`);
            }
        }

        // ------------------------------------------------------------------
        // Dashboard wiring (scheduler package pattern)
        // ------------------------------------------------------------------
        const beforeSend = async function(msg) {
            if (msg && msg.action === "save") {
                handleCommand(msg);
            }
            return msg;
        };

        const evts = {
            onAction: true,
            beforeSend,
            onInput: async function(msg) {
                if (msg && msg.context) {
                    handleCommand(msg);
                }
            }
        };

        if (group && typeof group.register === "function") {
            group.register(node, config, evts);
        } else {
            node.warn("No ui-group configured. Widget will not render in Dashboard.");
        }

        // ------------------------------------------------------------------
        // Lifecycle
        // ------------------------------------------------------------------
        RED.events.on("bldgblocks:alarms:state-change", node.alarmListener);

        // Periodic refresh: expires silences, prunes old cleared records,
        // and re-publishes so the GUI ages correctly. utils.clock keeps
        // this simulated-time testable.
        node.refreshTimer = utils.clock.setInterval(function() {
            const now = utils.clock.now();
            alarmCore.expireSilences(node.liveAlarms, now);
            alarmCore.pruneRecords(node.liveAlarms, now);
            publishState();
            updateStatus();
        }, 15 * 1000);

        publishState();
        updateStatus();

        node.on("close", function(done) {
            if (node.alarmListener) {
                RED.events.off("bldgblocks:alarms:state-change", node.alarmListener);
                node.alarmListener = null;
            }
            if (node.refreshTimer !== null) {
                utils.clock.clearInterval(node.refreshTimer);
                node.refreshTimer = null;
            }
            node.liveAlarms.clear();
            done();
        });
    }

    RED.nodes.registerType("ui-bb-alarm-center", AlarmCenterWidgetNode);
};