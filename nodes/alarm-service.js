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
//     (simulated-time testable)
//   - Notification delivery (Phase B): apprise mode shells out to the
//     apprise CLI (one spawn per target URL, retry on failure); direct mode
//     emits plans on the notifications output
//
// No backward-compatibility shims: this package owns every flow that uses
// it. The relay output shape is preserved (msg.alarm, msg.status,
// msg.activeAlarmCount, msg.alarmKey) with added fields.
// =========================================================================

module.exports = function(RED) {
    const utils = require("./utils")(RED);
    const alarmCore = require("../lib/alarm-core");
    const { spawn } = require("child_process");

    // How often the escalation/gate sweep runs.
    const SWEEP_INTERVAL_MS = 15 * 1000;

    // Apprise CLI delivery tuning. The CLI path is configurable per node
    // (appriseCli config field); this is the fallback when unset.
    const APPRICE_CLI_DEFAULT = "apprise";
    const APPRICE_TIMEOUT_MS = 30 * 1000;
    const APPRICE_RETRY_DELAY_MS = 5 * 1000;
    const APPRICE_MAX_ATTEMPTS = 2;

    // Map alarm priority → apprise notification type (-n flag).
    const APPRICE_TYPE = {
        urgent: "failure",
        high: "warning",
        normal: "info",
        low: "info"
    };

    function AlarmServiceNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // Initialize configuration
        node.name = config.name || "alarm-service";
        node.filterTopic = config.filterTopic || "";  // Optional: only listen to alarms with this topic
        node.filterPriority = config.filterPriority || "";  // Optional: only listen to this priority

        // Delivery mode: "apprise" (CLI subprocess) or "direct" (msg.notify
        // output). In apprise mode the gate suppresses delivery but never
        // the relay; in direct mode the gate is advisory only (the wired
        // flow decides).
        node.deliveryMode = config.deliveryMode === "direct" ? "direct" : "apprise";
        // Path to the apprise CLI executable.
        node.appriseCli = (config.appriseCli || "").trim() || APPRICE_CLI_DEFAULT;
        // Fallback target(s) when the roster has no tier-1 member: one or
        // more comma-separated apprise URLs (e.g. ntfy://ntfy.sh/<topic>).
        node.appriseTargetsRaw = config.appriseTargets || "";

        // Test seam: tests replace this with a stub before loading flows.
        node._spawn = spawn;

        // Delivery attempt queue. Each entry is { plan, attempt }. Retries
        // are scheduled on the real clock (network I/O must not block the
        // simulated-time sweep).
        node.deliveryQueue = [];
        node.deliveryTimer = null;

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

        /**
         * Sync one local record with the registry's shared silence state.
         * The registry is authoritative for silences (the widget sets them
         * from the GUI); local expireSilences keeps our copy tidy, then we
         * adopt whatever the registry says for this key.
         */
        function syncSilenceFromMaster(key, record) {
            const m = master();
            if (!m || typeof m.getSilences !== "function") {
                return;
            }
            m.expireSilences();
            const until = m.getSilences().get(key);
            record.silencedUntil = (typeof until === "number" && until > utils.clock.now())
                ? until
                : null;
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
                // Clear any stale ack AND silence for this key in the
                // master (fresh episode starts unacked and unsilenced).
                const m = master();
                if (m) {
                    m.clearAck(key);
                    if (typeof m.clearSilences === "function") {
                        m.clearSilences([key]);
                    }
                }
                record.silencedUntil = null;
                node.escalationFired.delete(key);

                // Anti-spam gate: transitions are the primary send trigger.
                // The gate suppresses NOTIFICATION DELIVERY only — the relay
                // output below is always faithful (relay fidelity first).
                const gateResult = alarmCore.gateCheck(node.gate, eventData, now);
                if (gateResult.reason === "storm-declared") {
                    node.warn(`Alarm storm detected (${alarmCore.DEFAULT_GATE.stormCount}+ distinct alarms) — individual notifications suppressed`);
                }

                updateStatus();
                sendEnriched(record, "active", eventData);

                if (gateResult.deliver) {
                    notifyTransition(eventData, record, now);
                } else if (gateResult.reason !== "ok") {
                    node.log(`[gate] ${gateResult.reason}: notification suppressed for ${key}`);
                }

            } else if (transition === "cleared") {
                const m = master();
                if (m) {
                    m.clearAck(key);
                    if (typeof m.clearSilences === "function") {
                        m.clearSilences([key]);
                    }
                }
                record.silencedUntil = null;
                node.escalationFired.delete(key);
                updateStatus();
                sendEnriched(record, "cleared", eventData);
            }
            // transition === null: duplicate event, no output (collectors
            // already dedupe on their side; this is belt-and-braces).
        };

        /**
         * Build + deliver the initial (tier 1) notification for a fresh
         * trigger. Roster/prefs come from the master; when no roster member
         * claims tier 1, the node-level apprise fallback targets apply
         * (apprise mode only — direct mode flows wire their own targets).
         */
        function notifyTransition(eventData, record, now) {
            const roster = master() ? master().getRoster() : [];
            const prefs = master() ? master().getPrefs() : {};
            const resolvedPrefs = alarmCore.resolvePrefs(prefs, eventData);

            // Rule override: tier 1 as usual, plus the rule's escalateTier
            // ("escalate to tier N immediately") when set.
            let targets = alarmCore.resolveInitialTargets(roster, eventData, resolvedPrefs, now);
            if (targets.length === 0 && node.deliveryMode === "apprise") {
                // Fallback: notify the node's own apprise target(s) when no
                // roster member claims tier 1. Comma-separated supported.
                targets = appriseFallbackTargets();
            }
            if (targets.length === 0) {
                return;
            }

            const plan = alarmCore.buildNotificationPlan(
                eventData, record, targets, null, resolvedPrefs, now
            );
            if (plan) {
                deliverPlan(plan);
            }
        }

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
            const m = master();
            const roster = m ? m.getRoster() : [];
            const prefs = m ? m.getPrefs() : {};
            for (const [key, record] of node.activeAlarms) {
                // Adopt the registry's shared silence state (the widget may
                // have silenced this alarm from the GUI since we last saw it).
                syncSilenceFromMaster(key, record);
                // Adopt the registry's persisted acks too — the widget's GUI
                // acks land there via recordAck, and a fresh trigger clears
                // them, so they can only belong to the current episode.
                const persisted = m ? m.getPersistedAcks().get(key) : null;
                if (persisted && persisted.acknowledged && !record.acknowledged) {
                    record.acknowledged = true;
                    record.ackBy = persisted.ackBy || "unknown";
                    record.ackAt = persisted.ackAt;
                }
                if (record.state !== true || record.acknowledged) {
                    continue;
                }
                let fired = node.escalationFired.get(key);
                if (!fired) {
                    fired = new Map();
                    node.escalationFired.set(key, fired);
                }
                const resolvedPrefs = alarmCore.resolvePrefs(prefs, record.lastEvent);
                const due = alarmCore.dueEscalationSteps(record, now, escalationPolicy(), fired, resolvedPrefs);
                for (const step of due) {
                    fired.set(step.stepIndex, now);
                    const escalation = {
                        level: step.stepIndex + 1,
                        tier: step.tier,
                        repeat: step.repeat
                    };
                    const targets = alarmCore.resolveTargets(roster, record.lastEvent, step.tier, resolvedPrefs, now);
                    const plan = alarmCore.buildNotificationPlan(
                        record.lastEvent, record, targets, escalation, resolvedPrefs, now
                    );
                    if (plan) {
                        deliverPlan(plan);
                    }
                }
            }

            // Coalesced summaries whose rate-limit window has closed:
            // deliver one summary notification per topic (apprise mode).
            for (const summary of alarmCore.drainCoalesced(node.gate, now)) {
                node.status({
                    fill: "yellow",
                    shape: "ring",
                    text: `coalesced ${summary.count} alarms for ${summary.topic}`
                });
                if (node.deliveryMode === "apprise") {
                    const summaryTargets = appriseFallbackTargets();
                    if (summaryTargets.length > 0) {
                        deliverPlan({
                            alarmKey: `coalesced:${summary.topic}`,
                            title: `Alarm summary: ${summary.count} notification(s) coalesced`,
                            message: `Topic "${summary.topic}" exceeded its rate limit; ${summary.count} notification(s) were coalesced into this summary.`,
                            priority: "normal",
                            topic: summary.topic,
                            escalationLevel: 0,
                            escalationTier: null,
                            isRepeat: false,
                            acknowledged: false,
                            value: null,
                            units: "",
                            timestamp: new Date(now).toISOString(),
                            targets: summaryTargets
                        });
                    }
                }
            }

            updateStatus();
        }

        /**
         * Node-level apprise fallback targets: comma-separated URLs from
         * the appriseTargets config field, used when the roster has no
         * tier-1 member for an event.
         */
        function appriseFallbackTargets() {
            if (!node.appriseTargetsRaw) {
                return [];
            }
            return node.appriseTargetsRaw
                .split(",")
                .map(t => t.trim())
                .filter(t => t !== "");
        }

        // ====================================================================
        // Notification delivery (Phase B)
        //
        // apprise mode: spawn the apprise CLI once per target URL with
        // retry on failure. direct mode: emit { notify: plan } on output 2.
        // Retries use the REAL clock (network I/O must not interact with
        // simulated time); tests stub node._spawn to capture invocations.
        // ====================================================================
        function deliverPlan(plan) {
            if (node.deliveryMode === "direct") {
                // Direct plans go to output 2 (the notifications port),
                // never output 1 (the alarm relay port).
                node.send([null, { notify: plan }]);
                return;
            }
            // One CLI invocation per target URL.
            for (const target of plan.targets) {
                enqueueDelivery({ plan, target, attempt: 1 });
            }
        }

        function enqueueDelivery(entry) {
            node.deliveryQueue.push(entry);
            if (node.deliveryTimer === null) {
                pumpDeliveryQueue();
            }
        }

        function pumpDeliveryQueue() {
            node.deliveryTimer = null;
            while (node.deliveryQueue.length > 0) {
                const entry = node.deliveryQueue.shift();
                sendViaApprise(entry.plan, entry.target, entry.attempt);
            }
        }

        function scheduleRetry(entry) {
            setTimeout(() => {
                node.deliveryQueue.push(entry);
                if (node.deliveryTimer === null) {
                    pumpDeliveryQueue();
                }
            }, APPRICE_RETRY_DELAY_MS);
        }

        /**
         * Spawn the apprise CLI for one target URL. On failure, retry up to
         * APPRICE_MAX_ATTEMPTS total, then warn and drop (alarms are
         * re-notified by the escalation ladder anyway).
         */
        function sendViaApprise(plan, target, attempt) {
            const type = APPRICE_TYPE[plan.priority] || "info";
            const body = plan.message
                ? `${plan.title}\n${plan.message}`
                : plan.title;

            let settled = false;
            let child;
            try {
                child = node._spawn(node.appriseCli, [
                    "--title", plan.title,
                    "--body", body,
                    "--notification-type", type,
                    target
                ]);
            } catch (err) {
                settled = true;
                handleAppriseFailure(plan, target, attempt, `spawn failed: ${err.message}`);
                return;
            }

            let stderr = "";
            const timer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try { child.kill("SIGKILL"); } catch (e) { /* already gone */ }
                    handleAppriseFailure(plan, target, attempt, "timed out");
                }
            }, APPRICE_TIMEOUT_MS);

            if (child.stderr) {
                child.stderr.on("data", d => { stderr += d.toString(); });
            }
            child.on("error", err => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                handleAppriseFailure(plan, target, attempt, `spawn error: ${err.message}`);
            });
            child.on("close", code => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (code === 0) {
                    node.log(`[apprise] delivered "${plan.title}" to ${target} (attempt ${attempt})`);
                } else {
                    handleAppriseFailure(plan, target, attempt, `exit ${code}: ${stderr.trim().slice(0, 200)}`);
                }
            });
        }

        function handleAppriseFailure(plan, target, attempt, reason) {
            if (attempt < APPRICE_MAX_ATTEMPTS) {
                node.warn(`[apprise] delivery failed for "${plan.title}" → ${target} (${reason}) — retrying`);
                scheduleRetry({ plan, target, attempt: attempt + 1 });
            } else {
                node.warn(`[apprise] delivery failed for "${plan.title}" → ${target} (${reason}) — giving up after ${attempt} attempt(s)`);
            }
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
                        // Also drop the master's persisted acks so a
                        // re-triggered key never resurfaces a stale ack.
                        const m = master();
                        if (m && typeof m.clearAllAcks === "function") {
                            m.clearAllAcks();
                        }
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
                    if (!node.activeAlarms.has(key)) {
                        utils.setStatusWarn(node, `silence: unknown alarm ${key}`);
                        return true;
                    }
                    // Write to BOTH the local records and the registry's
                    // shared silence state so the widget's GUI reflects it
                    // and other services honor it.
                    alarmCore.silence(node.activeAlarms, key, minutes, now);
                    const sm = master();
                    if (sm && typeof sm.setSilence === "function") {
                        sm.setSilence(key, minutes);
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
                    const sm = master();
                    if (sm && typeof sm.clearSilence === "function") {
                        sm.clearSilence(key);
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

                case "escalation": {
                    const m = master();
                    if (!m) {
                        utils.setStatusError(node, "escalation: no alarm-config master referenced");
                        return true;
                    }
                    const policy = msg.escalation || msg.payload;
                    m.setEscalation(policy || {});
                    utils.setStatusOK(node, "escalation: policy updated");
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

            // Drop pending deliveries (in-flight CLI children are left to
            // finish; their callbacks are no-ops once settled).
            node.deliveryQueue.length = 0;

            // Clear active alarms map
            node.activeAlarms.clear();
            node.escalationFired.clear();

            done();
        });
    }

    // Two outputs: 1 = alarm relay (existing contract), 2 = notifications
    // (direct mode only; apprise mode delivers internally via CLI).
    RED.nodes.registerType("alarm-service", AlarmServiceNode);
};