// =========================================================================
// alarm-service — stateless relay/filter over the alarm event bus.
//
// Per the Alarm Control Center plan (.working/ALARM_GUI_PLAN.html):
//   - Listens to bldgblocks:alarms:state-change from all collectors
//   - Filters by topic / priority (optional)
//   - Tracks active alarms and enriches msg.alarm IN PLACE with master
//     state: acknowledged, ackBy, ackAt, silencedUntil, escalationLevel
//   - Routes commands (ack / silence / unsilence / roster / prefs) to the
//     alarm-config master node, which owns persistence
//   - Escalation ladder + anti-spam gate run here on a utils.clock timer
//     (simulated-time testable); notification delivery is Phase B
//
// No backward-compatibility shims: this package owns every flow that uses
// it. The relay output shape is preserved (msg.alarm, msg.status,
// msg.activeAlarmCount, msg.alarmKey) with added fields.
// =========================================================================

module.exports = function(RED) {
    const utils = require("./utils")(RED);
    const alarmCore = require("../lib/alarm-core");

    // How often the escalation/gate sweep runs.
    const SWEEP_INTERVAL_MS = 15 * 1000;

    function AlarmServiceNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // Initialize configuration
        node.name = config.name || "alarm-service";
        node.filterTopic = config.filterTopic || "";  // Optional: only listen to alarms with this topic
        node.filterPriority = config.filterPriority || "";  // Optional: only listen to this priority

        // Delivery mode: "apprise" (Phase B) or "direct" (msg.notify output).
        // Phase A: plans are built but only logged; output 2 exists for
        // direct mode wiring.
        node.deliveryMode = config.deliveryMode === "direct" ? "direct" : "apprise";
        node.appriseUrl = config.appriseUrl || "";

        // Runtime state
        node.activeAlarms = new Map();  // Map of alarmKey → record (from alarm-core)
        node.alarmListener = null;
        node.sweepTimer = null;
        node.gate = alarmCore.createGateState(
            alarmCore.normalizeGateConfig({
                rateLimitMax: config.rateLimitMax,
                rateLimitWindowMs: config.rateLimitWindowMs,
                stormCount: config.stormCount,
                stormWindowMs: config.stormWindowMs
            })
        );
        // stepIndex → last fired timestamp, per alarm key
        node.escalationFired = new Map();

        // Resolve the master registry node (alarm-config) if referenced.
        // Resolved lazily: config-node references may not be resolvable at
        // construction time in all runtimes (and tests), so master() looks
        // up on demand and caches.
        node.masterId = config.alarmConfig || "";
        node._masterCache = null;

        utils.setStatusOK(node, "listening");

        // ====================================================================
        // Master access helpers
        // ====================================================================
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

        function persistedAcks() {
            const m = master();
            return m ? m.getPersistedAcks() : new Map();
        }

        // ====================================================================
        // Handle alarm events from collectors
        // ====================================================================
        node.alarmListener = function(eventData) {
            // Filter by topic if configured
            if (node.filterTopic && eventData.topic !== node.filterTopic) {
                return;
            }
            // Filter by priority if configured
            if (node.filterPriority && eventData.priority !== node.filterPriority) {
                return;
            }

            const now = utils.clock.now();
            const key = alarmCore.alarmKey(eventData);
            const { record, transition } = alarmCore.applyEvent(
                node.activeAlarms, eventData, now, persistedAcks()
            );

            if (transition === "triggered") {
                // Clear any stale ack for this key in the master (fresh episode).
                const m = master();
                if (m) {
                    m.clearAck(key);
                }
                node.escalationFired.delete(key);

                // Anti-spam gate: transitions are the primary send trigger.
                // Phase A: the gate is evaluated and logged but does NOT
                // suppress the relay output — relay fidelity comes first.
                // Phase B applies gating to notification delivery only.
                const gateResult = alarmCore.gateCheck(node.gate, eventData, now);
                if (gateResult.reason === "storm-declared") {
                    node.warn(`Alarm storm detected (${alarmCore.DEFAULT_GATE.stormCount}+ distinct alarms) — individual notifications suppressed`);
                }

                updateStatus();
                sendEnriched(record, "active", eventData);

            } else if (transition === "cleared") {
                const m = master();
                if (m) {
                    m.clearAck(key);
                }
                node.escalationFired.delete(key);
                updateStatus();
                sendEnriched(record, "cleared", eventData);
            }
            // transition === null: duplicate event, no output (collectors
            // already dedupe on their side; this is belt-and-braces).
        };

        // ====================================================================
        // Status + enriched output
        // ====================================================================
        function updateStatus() {
            const activeCount = countActive();
            const ackedCount = countAcked();
            if (activeCount === 0) {
                utils.setStatusOK(node, "listening (no active alarms)");
            } else if (ackedCount === activeCount) {
                utils.setStatusWarn(node, `${activeCount} active (all acknowledged)`);
            } else {
                utils.setStatusError(node, `${activeCount} active alarm(s)`);
            }
        }

        function countActive() {
            let n = 0;
            for (const record of node.activeAlarms.values()) {
                if (record.state === true) n++;
            }
            return n;
        }

        function countAcked() {
            let n = 0;
            for (const record of node.activeAlarms.values()) {
                if (record.state === true && record.acknowledged) n++;
            }
            return n;
        }

        /**
         * Send the enriched relay message. msg.alarm carries the full event
         * payload enhanced IN PLACE with master/record state.
         */
        function sendEnriched(record, stateLabel, eventData) {
            const key = alarmCore.alarmKey(eventData);
            const now = utils.clock.now();
            const escalationLevel = alarmCore.escalationLevelFor(record, now, escalationPolicy());

            const enrichedAlarm = Object.assign({}, eventData, {
                acknowledged: !!(record && record.acknowledged),
                ackBy: record ? record.ackBy : null,
                ackAt: record ? record.ackAt : null,
                silencedUntil: record ? record.silencedUntil : null,
                escalationLevel: escalationLevel
            });

            const msg = {
                alarm: enrichedAlarm,
                status: { state: stateLabel, transition: eventData.transition },
                activeAlarmCount: countActive(),
                alarmKey: key
            };
            node.send(msg);
        }

        // ====================================================================
        // Escalation + gate sweep (utils.clock — simulated-time testable)
        // ====================================================================
        function escalationPolicy() {
            const m = master();
            return m ? m.getEscalation() : alarmCore.DEFAULT_ESCALATION;
        }

        function sweep() {
            const now = utils.clock.now();

            // Expire silences and prune old cleared records.
            alarmCore.expireSilences(node.activeAlarms, now);
            alarmCore.pruneRecords(node.activeAlarms, now);

            // Escalation: fire due ladder steps for unacked active alarms.
            const roster = master() ? master().getRoster() : [];
            const prefs = master() ? master().getPrefs() : {};
            for (const [key, record] of node.activeAlarms) {
                if (record.state !== true || record.acknowledged) {
                    continue;
                }
                let fired = node.escalationFired.get(key);
                if (!fired) {
                    fired = new Map();
                    node.escalationFired.set(key, fired);
                }
                const due = alarmCore.dueEscalationSteps(record, now, escalationPolicy(), fired);
                for (const step of due) {
                    fired.set(step.stepIndex, now);
                    const escalation = {
                        level: step.stepIndex + 1,
                        tier: step.tier,
                        repeat: step.repeat
                    };
                    const targets = alarmCore.resolveTargets(roster, record.lastEvent, step.tier);
                    const resolvedPrefs = alarmCore.resolvePrefs(prefs, record.lastEvent);
                    const plan = alarmCore.buildNotificationPlan(
                        record.lastEvent, record, targets, escalation, resolvedPrefs, now
                    );
                    if (plan) {
                        deliverPlan(plan);
                    }
                }
            }

            // Coalesced summaries whose rate-limit window has closed.
            for (const summary of alarmCore.drainCoalesced(node.gate, now)) {
                node.status({
                    fill: "yellow",
                    shape: "ring",
                    text: `coalesced ${summary.count} alarms for ${summary.topic}`
                });
            }

            updateStatus();
        }

        // ====================================================================
        // Notification delivery (Phase A: apprise POST stub + direct output)
        // ====================================================================
        function deliverPlan(plan) {
            if (node.deliveryMode === "direct") {
                node.send([{ notify: plan }, null]);
                return;
            }
            // Apprise mode: Phase B wires the HTTP POST. For now, log so the
            // plan is visible and testable without a network dependency.
            node.log(`[apprise] notification plan: ${plan.title} → ${plan.targets.length} target(s)`);
        }

        // ====================================================================
        // Command handling (wired input + GUI save messages)
        // ====================================================================
        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            // GUI save messages (Dashboard 2.0 widget, Phase C) carry the
            // same command shapes — handled identically.
            if (msg.hasOwnProperty("context")) {
                const handled = handleCommand(msg, send);
                if (handled) {
                    if (done) done();
                    return;
                }
            }

            // Pass-through: relay incoming message downstream
            send(msg);
            if (done) done();
        });

        /**
         * Handle a command message. Returns true when the message was a
         * command (consumed), false for pass-through.
         */
        function handleCommand(msg, send) {
            const now = utils.clock.now();

            switch (msg.context) {
                case "getStatus": {
                    const alarmArray = Array.from(node.activeAlarms.values())
                        .filter(r => r.state === true)
                        .map(r => Object.assign({}, r.lastEvent, {
                            acknowledged: r.acknowledged,
                            ackBy: r.ackBy,
                            ackAt: r.ackAt,
                            silencedUntil: r.silencedUntil,
                            triggeredAt: r.triggeredAt
                        }));
                    send({
                        payload: alarmArray,
                        activeCount: alarmArray.length,
                        timestamp: new Date(now).toISOString()
                    });
                    utils.setStatusOK(node, `status: ${alarmArray.length} alarms`);
                    return true;
                }

                case "clearAll": {
                    if (msg.payload === true) {
                        node.activeAlarms.clear();
                        node.escalationFired.clear();
                        utils.setStatusOK(node, "listening (cleared)");
                        return true;
                    }
                    return false;
                }

                case "ack": {
                    const key = msg.alarmKey || (msg.payload && msg.payload.alarmKey);
                    const user = msg.user || (msg.payload && msg.payload.user) || "unknown";
                    if (!key) {
                        utils.setStatusError(node, "ack: missing alarmKey");
                        return true;
                    }
                    const changed = alarmCore.acknowledge(node.activeAlarms, key, user, now);
                    const m = master();
                    if (m) {
                        m.recordAck(key, user);
                    }
                    // Re-send the enriched alarm so flows/GUI see the update.
                    const record = node.activeAlarms.get(key);
                    if (record && changed) {
                        sendEnriched(record, "active", record.lastEvent);
                    } else if (!record) {
                        utils.setStatusWarn(node, `ack: unknown alarm ${key}`);
                    }
                    return true;
                }

                case "silence": {
                    const key = msg.alarmKey || (msg.payload && msg.payload.alarmKey);
                    const minutes = msg.minutes !== undefined ? msg.minutes
                        : (msg.payload && msg.payload.minutes);
                    if (!key) {
                        utils.setStatusError(node, "silence: missing alarmKey");
                        return true;
                    }
                    const until = alarmCore.silence(node.activeAlarms, key, minutes, now);
                    if (until === null && !node.activeAlarms.has(key)) {
                        utils.setStatusWarn(node, `silence: unknown alarm ${key}`);
                    }
                    return true;
                }

                case "unsilence": {
                    const key = msg.alarmKey || (msg.payload && msg.payload.alarmKey);
                    if (!key) {
                        utils.setStatusError(node, "unsilence: missing alarmKey");
                        return true;
                    }
                    if (!alarmCore.unsilence(node.activeAlarms, key)) {
                        utils.setStatusWarn(node, `unsilence: no active silence for ${key}`);
                    }
                    return true;
                }

                case "roster": {
                    const m = master();
                    if (!m) {
                        utils.setStatusError(node, "roster: no alarm-config master referenced");
                        return true;
                    }
                    const roster = Array.isArray(msg.payload) ? msg.payload : msg.roster;
                    m.setRoster(roster || []);
                    utils.setStatusOK(node, `roster: ${m.getRoster().length} member(s)`);
                    return true;
                }

                case "prefs": {
                    const m = master();
                    if (!m) {
                        utils.setStatusError(node, "prefs: no alarm-config master referenced");
                        return true;
                    }
                    const prefs = msg.prefs || msg.payload;
                    m.setPrefs(prefs || {});
                    utils.setStatusOK(node, `prefs: ${Object.keys(m.getPrefs()).length} topic(s)`);
                    return true;
                }

                default:
                    return false;
            }
        }

        // ====================================================================
        // Lifecycle
        // ====================================================================
        RED.events.on("bldgblocks:alarms:state-change", node.alarmListener);
        node.sweepTimer = utils.clock.setInterval(sweep, SWEEP_INTERVAL_MS);

        node.on("close", function(done) {
            // Remove alarm listener
            if (node.alarmListener) {
                RED.events.off("bldgblocks:alarms:state-change", node.alarmListener);
                node.alarmListener = null;
            }
            if (node.sweepTimer !== null) {
                utils.clock.clearInterval(node.sweepTimer);
                node.sweepTimer = null;
            }

            // Clear active alarms map
            node.activeAlarms.clear();
            node.escalationFired.clear();

            done();
        });
    }

    // Two outputs: 1 = alarm relay (existing contract), 2 = notifications
    // (direct mode only; Apprise mode delivers internally in Phase B).
    RED.nodes.registerType("alarm-service", AlarmServiceNode);
};