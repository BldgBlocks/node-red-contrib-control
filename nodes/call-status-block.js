// ============================================================================
// Call Status Block - Equipment Call/Status Monitor
// ============================================================================
// Monitors call and status signals to detect equipment faults, communication
// losses, and synchronization errors.
//
// State machine: IDLE → WAITING_FOR_STATUS → RUNNING → STATUS_LOST
//
// Both "call" and "status" are typed inputs — they can come from msg
// properties, flow variables, global variables, or static boolean values.
// On every incoming message (and on each periodic self-check, see below):
//   1. Evaluate call value from typed inputs
//   2. Evaluate status value from typed inputs
//   3. Refresh status-freshness timestamps (only when status=true)
//   4. Process state transitions and alarm conditions
//
// The node also re-evaluates itself every pollInterval seconds. This is not
// a polling architecture — upstream flows deliver messages on their own
// schedule — it is a self-check so time-based alarms (status timeout,
// heartbeat staleness, clear-delay grace) are detected even when no message
// happens to arrive.
//
// Alarm conditions (recomputed from state on every evaluation):
//   - No status received within statusTimeout after call activates
//   - Status stale during active call (no status=true within heartbeatTimeout)
//   - Status lost during active call (status goes false mid-cycle)
//   - Status remains active after call deactivates (equipment stuck)
//   - Status active without any call (unexpected equipment activity)
//
// Alarms are LEVEL signals recomputed from state on every evaluation. A
// transition (raise/clear) is reported via msg.alarmEvent so downstream
// consumers can edge-trigger without diffing.
// ============================================================================

module.exports = function(RED) {
    const utils = require('./utils')(RED);

    // Fallback tolerance window when neither heartbeat nor status timeout is
    // configured and status drops mid-run (ms).
    const DEFAULT_LOST_WINDOW_MS = 5000;

    function CallStatusBlockNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // ====================================================================
        // Configuration — safe parse helpers
        // ====================================================================
        const num = (v, fallback) => { const n = parseFloat(v); return isNaN(n) ? fallback : n; };

        node.config = {
            pollInterval: Math.max(num(config.pollInterval, 1), 0.1),  // seconds; floor 100ms
            statusTimeout: Math.max(num(config.statusTimeout, 30), 0),  // 0 = disabled
            heartbeatTimeout: Math.max(num(config.heartbeatTimeout, 0), 0),  // 0 = disabled
            clearDelay: Math.max(num(config.clearDelay, 10), 0),
            debounce: Math.max(num(config.debounce, 0), 0),  // ms, 0 = disabled (immediate)
            runLostStatus: config.runLostStatus === true,
            noStatusOnRun: config.noStatusOnRun !== false,
            statusWithoutCall: config.statusWithoutCall !== false,
            runLostStatusMessage: config.runLostStatusMessage || "Status lost during run",
            noStatusOnRunMessage: config.noStatusOnRunMessage || "No status received during run",
            statusWithoutCallMessage: config.statusWithoutCallMessage || "Status active without call"
        };

        // Typed-input sources (re-evaluated on every message and self-check)
        node.callValueConfig = config.callValue;
        node.callValueTypeConfig = config.callValueType;
        node.statusValueConfig = config.statusValue;
        node.statusValueTypeConfig = config.statusValueType;

        // ====================================================================
        // Runtime state
        // ====================================================================
        node.requestedState = false;      // What we want equipment to do (call)
        node.actualState = false;         // What equipment is actually doing (status)
        node.alarm = false;
        node.alarmMessage = "";
        node.lastStatusTime = null;       // Last time status=true was observed
        node.lastChangeTime = null;       // When requestedState last changed
        node.neverReceivedStatus = true;
        node.callDeactivatedAt = null;    // Timestamp of last call off transition

        // Debounce state
        node.pendingStatus = null;        // Candidate status value awaiting confirmation
        node.pendingStatusSince = null;   // When the candidate first appeared

        // Output bookkeeping
        node.lastOutput = null;           // Last output message sent (change detection)
        node.lastAlarmEvent = null;       // "raise" | "clear" | null

        // ====================================================================
        // State machine
        // ====================================================================
        const STATES = {
            IDLE: "IDLE",
            WAITING_FOR_STATUS: "WAITING_FOR_STATUS",
            RUNNING: "RUNNING",
            STATUS_LOST: "STATUS_LOST"
        };

        function getCurrentState() {
            if (!node.requestedState) {
                return STATES.IDLE;
            }
            if (node.neverReceivedStatus) {
                return STATES.WAITING_FOR_STATUS;
            }
            if (node.actualState) {
                return STATES.RUNNING;
            }
            return STATES.STATUS_LOST;
        }

        // ====================================================================
        // Typed-input evaluation helpers
        // NOTE: local variant — also accepts numeric 1/0 and common string
        // forms ("1"/"0"/"on"/"off", case-insensitive) as true/false.
        // ====================================================================
        function evalBool(configValue, configType, fallback, msg) {
            return utils.evaluateNodeProperty(configValue, configType, node, msg)
                .then(val => {
                    if (typeof val === "boolean") return val;
                    if (typeof val === "string") {
                        const lower = val.toLowerCase();
                        if (lower === "true" || lower === "1" || lower === "on") return true;
                        if (lower === "false" || lower === "0" || lower === "off") return false;
                    }
                    if (val === 1) return true;
                    if (val === 0) return false;
                    return fallback;
                })
                .catch(() => fallback);
        }

        // ====================================================================
        // Output builder
        // ====================================================================
        function buildOutput() {
            const out = {
                payload: node.requestedState,
                status: {
                    call: node.requestedState,
                    status: node.actualState,
                    alarm: node.alarm,
                    alarmMessage: node.alarmMessage
                },
                diagnostics: {
                    state: getCurrentState(),
                    pollInterval: node.config.pollInterval,
                    neverReceivedStatus: node.neverReceivedStatus,
                    lastStatusTime: node.lastStatusTime,
                    timeSinceLastStatus: node.lastStatusTime ? utils.clock.now() - node.lastStatusTime : null
                }
            };
            if (node.lastAlarmEvent) {
                out.alarmEvent = node.lastAlarmEvent;
            }
            return out;
        }

        // Send only when something observable changed (or on explicit force).
        // Keeps self-check evaluations from flooding downstream with identical
        // messages while guaranteeing every raise/clear transition is emitted
        // exactly once (alarmEvent rides on the changed message).
        function maybeSend(force) {
            const out = buildOutput();
            const prev = node.lastOutput;
            const changed = !prev ||
                prev.payload !== out.payload ||
                prev.status.call !== out.status.call ||
                prev.status.status !== out.status.status ||
                prev.status.alarm !== out.status.alarm ||
                prev.status.alarmMessage !== out.status.alarmMessage ||
                prev.diagnostics.state !== out.diagnostics.state ||
                out.alarmEvent !== undefined;
            if (force || changed) {
                node.lastOutput = out;
                node.send(out);
            }
            return changed;
        }

        // ====================================================================
        // Status display
        // ====================================================================
        function updateNodeStatus() {
            // Transient error statuses (e.g. invalid reset) are held briefly
            // so a self-check doesn't clobber them instantly.
            if (node.suppressStatusUpdateUntil && utils.clock.now() < node.suppressStatusUpdateUntil) {
                return;
            }
            const state = getCurrentState();
            let text;

            if (node.alarm) {
                text = `ALARM: ${node.alarmMessage} | call:${node.requestedState} status:${node.actualState}`;
                utils.setStatusError(node, text);
            } else if (state === STATES.WAITING_FOR_STATUS) {
                text = `call:ON status:WAITING | timeout ${node.config.statusTimeout}s`;
                utils.setStatusBusy(node, text);
            } else if (node.requestedState && node.actualState) {
                const hb = node.config.heartbeatTimeout > 0 ? ` | heartbeat:${node.config.heartbeatTimeout}s` : "";
                text = `call:ON status:ON | running${hb}`;
                utils.setStatusOK(node, text);
            } else if (!node.requestedState && node.actualState) {
                text = `call:OFF status:ON | waiting for deactivation`;
                utils.setStatusWarn(node, text);
            } else if (node.requestedState && !node.actualState && !node.neverReceivedStatus) {
                text = `call:ON status:OFF | status lost`;
                utils.setStatusWarn(node, text);
            } else {
                text = `call:OFF status:OFF | idle`;
                utils.setStatusUnchanged(node, text);
            }
        }

        // ====================================================================
        // Status change confirmation (debounce)
        //
        // When debounce is configured, a status change must persist across
        // the window before it is committed to actualState. The window is
        // measured against the clock (messages and self-check evaluations
        // both advance it) — no timer objects, nothing to leak or clobber.
        // Debounce=0 commits immediately.
        // ====================================================================
        function updateDebounce(newStatus, now) {
            if (node.config.debounce <= 0) {
                // No debounce — commit immediately.
                node.pendingStatus = null;
                node.pendingStatusSince = null;
                return newStatus !== node.actualState;
            }

            if (node.pendingStatus !== null && newStatus === node.pendingStatus) {
                // Candidate re-observed (a self-check re-reads the same value
                // or a message confirms it) — commit once the window has
                // elapsed.
                if (now - node.pendingStatusSince >= node.config.debounce) {
                    node.pendingStatus = null;
                    node.pendingStatusSince = null;
                    return true;
                }
                return false;
            }

            if (newStatus === node.actualState) {
                // Observed value matches the committed state — nothing to
                // confirm; discard any stale candidate.
                node.pendingStatus = null;
                node.pendingStatusSince = null;
                return false;
            }

            // New candidate (or the previous one reverted) — (re)start the
            // confirmation window.
            node.pendingStatus = newStatus;
            node.pendingStatusSince = now;
            return false;
        }

        // ====================================================================
        // Alarm evaluation — recomputed from state on every evaluation.
        // Level-based: a stale timer can never raise a phantom alarm, and
        // recovery is automatic on the next evaluation.
        // ====================================================================
        function evaluateAlarms(now) {
            const cfg = node.config;
            let alarm = false;
            let message = "";

            if (node.requestedState) {
                // --- Call active: run-related conditions ---

                // 1. No status received within the initial timeout.
                if (cfg.noStatusOnRun && cfg.statusTimeout > 0 && node.neverReceivedStatus) {
                    const waited = node.lastChangeTime ? now - node.lastChangeTime : 0;
                    if (waited >= cfg.statusTimeout * 1000) {
                        alarm = true;
                        message = cfg.noStatusOnRunMessage;
                    }
                }

                // 2. Status stale during run (heartbeat freshness).
                if (!alarm && !node.neverReceivedStatus && node.actualState &&
                    cfg.heartbeatTimeout > 0 && cfg.runLostStatus) {
                    const age = node.lastStatusTime ? now - node.lastStatusTime : Infinity;
                    if (age > cfg.heartbeatTimeout * 1000) {
                        alarm = true;
                        message = cfg.runLostStatusMessage;
                    }
                }

                // 3. Status explicitly false mid-run — alarm only after the
                // tolerance window (heartbeat, else status timeout, else 5s)
                // has passed since the last confirmed running observation.
                if (!alarm && !node.neverReceivedStatus && !node.actualState && cfg.runLostStatus) {
                    const window = cfg.heartbeatTimeout > 0
                        ? cfg.heartbeatTimeout * 1000
                        : (cfg.statusTimeout > 0 ? cfg.statusTimeout * 1000 : DEFAULT_LOST_WINDOW_MS);
                    const sinceRunning = node.lastStatusTime ? now - node.lastStatusTime : window;
                    if (sinceRunning >= window) {
                        alarm = true;
                        message = cfg.runLostStatusMessage;
                    }
                }
            } else {
                // --- Call inactive ---

                if (node.callDeactivatedAt !== null) {
                    // Grace period after deactivation: the equipment is allowed
                    // to wind down. Alarm "stuck" only if status is still true
                    // beyond the clearDelay window.
                    const sinceOff = now - node.callDeactivatedAt;
                    if (node.actualState && sinceOff >= cfg.clearDelay * 1000) {
                        alarm = true;
                        message = "Status not clearing after call deactivated";
                    }
                } else if (node.actualState && cfg.statusWithoutCall && node.lastChangeTime === null) {
                    // Status active without any call ever having been requested
                    // (unexpected equipment activity on a cold node).
                    alarm = true;
                    message = cfg.statusWithoutCallMessage;
                }
            }

            // Report raise/clear transitions.
            const prevAlarm = node.alarm;
            node.alarm = alarm;
            node.alarmMessage = alarm ? message : "";
            node.lastAlarmEvent = (!prevAlarm && alarm) ? "raise"
                : (prevAlarm && !alarm) ? "clear"
                : null;
        }

        // ====================================================================
        // Reset all state
        // ====================================================================
        function resetState() {
            node.requestedState = false;
            node.actualState = false;
            node.alarm = false;
            node.alarmMessage = "";
            node.lastStatusTime = null;
            node.lastChangeTime = null;
            node.neverReceivedStatus = true;
            node.callDeactivatedAt = null;
            node.pendingStatus = null;
            node.pendingStatusSince = null;
            node.lastAlarmEvent = null;
            utils.setStatusOK(node, "state reset");
            evaluateAlarms(utils.clock.now());
            maybeSend(true);
            updateNodeStatus();
        }

        // ====================================================================
        // Core evaluation — runs on every incoming message and every
        // periodic self-check
        // ====================================================================
        async function evaluate(msg) {
            let callValue, statusValue;
            try {
                const results = await Promise.all([
                    evalBool(node.callValueConfig, node.callValueTypeConfig, node.requestedState, msg),
                    evalBool(node.statusValueConfig, node.statusValueTypeConfig, node.actualState, msg)
                ]);
                callValue = results[0];
                statusValue = results[1];
            } catch (err) {
                node.error(`Error evaluating properties: ${err.message}`);
                utils.setStatusError(node, `eval error: ${err.message}`);
                return;
            }

            const now = utils.clock.now();

            // Distinguish a message-driven evaluation from a self-check.
            // On a self-check (msg === undefined), msg-typed inputs cannot
            // resolve — evalBool falls back to the current state. That
            // fallback must NOT be treated as a fresh equipment observation,
            // or the heartbeat freshness window would never expire. Only
            // actual messages refresh lastStatusTime.
            const fromMessage = msg !== undefined;

            // --- Call transition handling ---
            if (callValue !== node.requestedState) {
                node.requestedState = callValue;
                node.lastChangeTime = now;
                node.pendingStatus = null;
                node.pendingStatusSince = null;

                if (callValue) {
                    // Call activated — start a fresh monitoring cycle.
                    node.neverReceivedStatus = true;
                    node.callDeactivatedAt = null;
                } else {
                    // Call deactivated — record the time; grace-period logic
                    // in evaluateAlarms handles wind-down vs. stuck detection.
                    node.callDeactivatedAt = now;
                }
            }

            // --- Status freshness (only true confirms the equipment responded;
            // only a real message carries a genuine observation) ---
            if (fromMessage && statusValue === true) {
                node.lastStatusTime = now;
                node.neverReceivedStatus = false;
            }

            // --- Status change confirmation (debounce) ---
            // On a self-check a msg-typed source cannot be re-read and falls
            // back to the committed state — that fallback is NOT an
            // observation, so it must not disturb a pending candidate.
            // However, a self-check must still ADVANCE the confirmation window
            // (the candidate was genuinely observed by the last message);
            // otherwise a change that arrives once would never commit without
            // further messages. Flow/global sources are re-read fresh each
            // evaluation and feed the window as genuine observations.
            const freshObservation = fromMessage ||
                (node.statusValueTypeConfig !== "msg" && node.statusValueTypeConfig !== "jsonata");
            if (freshObservation) {
                if (updateDebounce(statusValue, now)) {
                    node.actualState = statusValue;
                }
            } else if (node.pendingStatus !== null &&
                       node.pendingStatus !== node.actualState &&
                       now - node.pendingStatusSince >= node.config.debounce) {
                // Self-check with a matured msg-typed candidate: the last
                // genuine observation (the message that started the window)
                // still holds — commit the CANDIDATE value (statusValue is
                // the fallback = old committed state on self-checks).
                const committed = node.pendingStatus;
                node.pendingStatus = null;
                node.pendingStatusSince = null;
                node.actualState = committed;
            }

            // --- Alarms (level recomputed from current state) ---
            evaluateAlarms(now);

            maybeSend(false);
            updateNodeStatus();
        }

        // ====================================================================
        // Initial status + periodic self-check timer
        // ====================================================================
        utils.setStatusUnchanged(node, "call:OFF status:OFF | idle");

        const checkMs = node.config.pollInterval * 1000;
        node.checkTimer = utils.clock.setInterval(() => {
            evaluate(undefined).catch(err => {
                utils.setStatusError(node, `check error: ${err.message}`);
            });
        }, checkMs);

        // ====================================================================
        // Main input handler
        // ====================================================================
        node.on("input", async function(msg, send, done) {
            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            // Handle reset context (project convention)
            if (msg.hasOwnProperty("context") && msg.context === "reset") {
                if (msg.payload === true) {
                    resetState();
                } else {
                    utils.setStatusError(node, "invalid reset");
                    // Keep the error status visible — a self-check must not
                    // immediately overwrite it with the idle display.
                    node.suppressStatusUpdateUntil = utils.clock.now() + 2000;
                }
                if (done) done();
                return;
            }

            await evaluate(msg);
            if (done) done();
        });

        // ====================================================================
        // Cleanup
        // ====================================================================
        node.on("close", function(done) {
            if (node.checkTimer) {
                utils.clock.clearInterval(node.checkTimer);
                node.checkTimer = null;
            }
            done();
        });
    }

    RED.nodes.registerType("call-status-block", CallStatusBlockNode);
};