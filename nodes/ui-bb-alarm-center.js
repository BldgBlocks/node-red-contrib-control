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

        function publishState() {
            if (!base || !base.stores || !base.stores.state ||
                    typeof base.stores.state.set !== "function") {
                return;
            }
            const m = master();
            base.stores.state.set(base, node, null, "alarms", buildAlarmList());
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
            const { record } = alarmCore.applyEvent(node.liveAlarms, eventData, now, null);
            if (record) {
                publishState();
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
                    }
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
                    break;
                }

                case "unsilence": {
                    const key = msg.alarmKey;
                    if (!key) {
                        node.warn("unsilence: missing alarmKey");
                        return;
                    }
                    alarmCore.unsilence(node.liveAlarms, key);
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

            publishState();
            updateStatus();
        }

        function updateStatus() {
            const active = buildAlarmList().filter(a => a.state === true);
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