// =========================================================================
// alarm-config — the alarm REGISTRY and MASTER state holder.
//
// Per the Alarm Control Center plan (.working/ALARM_GUI_PLAN.html):
// the config node is the master. It owns:
//   - the alarm registry (collector metadata, keyed by nodeId)
//   - ack / silence records (keyed by alarm key, persisted)
//   - the roster and notification preferences (persisted)
//   - persistence to ~/.bldgblocks/alarms/<id>.json (authoritative) with
//     a node-context mirror (scheduler package pattern)
//
// alarm-service nodes are stateless relays/filters: they listen to the
// event bus, apply filters, enrich events with master state, and route
// commands back to the registry.
// =========================================================================

const fs = require("fs");
const path = require("path");
const alarmCore = require("../lib/alarm-core");

module.exports = function(RED) {
    const utils = require("./utils")(RED);

    function stateFilePath(RED, nodeId) {
        const userDir = RED.settings && RED.settings.userDir ? RED.settings.userDir : process.cwd();
        return path.join(userDir, ".bldgblocks", "alarms", "alarm-config-" + nodeId + ".json");
    }

    function AlarmConfigNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // Register this registry with utils for global lookup
        utils.registerRegistryNode(node);

        // --- Registry: collector metadata keyed by collector node ID -------
        // Format: { "nodeId": { name, severity, status, title, message, topic, value, timestamp } }
        node.alarms = new Map();

        // --- Master state (persisted) ---------------------------------------
        // ackRecords: Map key → { acknowledged, ackBy, ackAt }
        // silenceRecords: Map key → silencedUntil (ms epoch). Shared with
        //   services and the widget so a GUI silence actually suppresses
        //   service delivery. Silences are runtime state: persisted for
        //   convenience but pruned on restore when already expired.
        // (escalation policy lives here too; per-service escalation fire
        //  tracking stays local to each service.)
        node.ackRecords = new Map();
        node.silenceRecords = new Map();
        node.roster = [];
        node.prefs = {};
        node.escalation = JSON.parse(JSON.stringify(alarmCore.DEFAULT_ESCALATION));

        node.persistWarned = false;
        node.lastPersistedJson = null;

        // ------------------------------------------------------------------
        // Persistence — file store authoritative, context mirror (scheduler
        // package pattern). Write-on-change: skip when nothing changed.
        // ------------------------------------------------------------------
        function masterState() {
            return {
                acks: Array.from(node.ackRecords.entries()),
                silences: Array.from(node.silenceRecords.entries()),
                roster: node.roster,
                prefs: node.prefs,
                escalation: node.escalation,
                timestamp: Date.now()
            };
        }

        function persist() {
            const state = masterState();
            const compareJson = JSON.stringify(Object.assign({}, state, { timestamp: 0 }));
            if (compareJson === node.lastPersistedJson) {
                return;
            }
            node.lastPersistedJson = compareJson;

            const stateFile = stateFilePath(RED, node.id);
            try {
                const stateDir = path.dirname(stateFile);
                if (!fs.existsSync(stateDir)) {
                    fs.mkdirSync(stateDir, { recursive: true });
                }
                fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
            } catch (err) {
                if (!node.persistWarned) {
                    node.persistWarned = true;
                    node.warn("Failed to write alarm state file: " + err.message);
                }
            }

            // Context mirror is best-effort.
            try {
                node.context().set("alarmMasterState", state);
            } catch (_err) {
                // ignore
            }
        }

        function restore() {
            let state = null;
            const stateFile = stateFilePath(RED, node.id);
            try {
                if (fs.existsSync(stateFile)) {
                    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
                }
            } catch (_err) {
                // fall through to context mirror
            }
            if (!state) {
                try {
                    state = node.context().get("alarmMasterState");
                } catch (_err) {
                    state = null;
                }
            }
            if (!state) {
                return;
            }

            node.ackRecords = new Map(Array.isArray(state.acks) ? state.acks : []);
            // Silences are runtime state: drop any that already expired
            // while the flow was down.
            node.silenceRecords = new Map(
                (Array.isArray(state.silences) ? state.silences : [])
                    .filter(([, until]) => typeof until === "number" && until > utils.clock.now())
            );
            node.roster = alarmCore.normalizeRoster(state.roster);
            node.prefs = alarmCore.normalizePrefs(state.prefs);
            if (state.escalation && typeof state.escalation === "object") {
                // Sanitize persisted escalation (drop unknown priority keys,
                // clamp ladder steps) rather than trusting the file verbatim.
                node.escalation = Object.assign(
                    JSON.parse(JSON.stringify(alarmCore.DEFAULT_ESCALATION)),
                    alarmCore.normalizeEscalation(state.escalation)
                );
            }
        }

        restore();

        // ------------------------------------------------------------------
        // Registry API (unchanged contract — collectors use these)
        // ------------------------------------------------------------------
        node.register = function(nodeId, meta) {
            if (!nodeId || typeof nodeId !== "string") {
                return false;
            }
            if (node.alarms.has(nodeId)) {
                const existing = node.alarms.get(nodeId);
                meta = Object.assign({}, existing, meta);
            }
            node.alarms.set(nodeId, meta);
            return true;
        };

        node.unregister = function(nodeId) {
            node.alarms.delete(nodeId);
        };

        node.lookup = function(nodeId) {
            return node.alarms.get(nodeId);
        };

        node.updateStatus = function(nodeId, status) {
            if (node.alarms.has(nodeId)) {
                const alarm = node.alarms.get(nodeId);
                alarm.status = status; // 'active' or 'cleared'
                alarm.lastUpdate = new Date().toISOString();
                return true;
            }
            return false;
        };

        node.getAll = function() {
            const arr = [];
            for (const [nodeId, meta] of node.alarms.entries()) {
                arr.push({ nodeId, ...meta });
            }
            return arr;
        };

        // ------------------------------------------------------------------
        // Master state API (used by alarm-service nodes)
        // ------------------------------------------------------------------

        /** Persisted ack lookup for a key (Map). */
        node.getPersistedAcks = function() {
            return node.ackRecords;
        };

        /** Record an ack. Returns true when something changed. */
        node.recordAck = function(key, user) {
            const now = utils.clock.now();
            const existing = node.ackRecords.get(key);
            if (existing && existing.acknowledged) {
                return false;
            }
            node.ackRecords.set(key, {
                acknowledged: true,
                ackBy: user || "unknown",
                ackAt: now
            });
            persist();
            return true;
        };

        /** Clear the ack for a key (e.g., alarm cleared). */
        node.clearAck = function(key) {
            if (!node.ackRecords.has(key)) {
                return false;
            }
            node.ackRecords.delete(key);
            persist();
            return true;
        };

        /** Clear ALL persisted acks (e.g., service clearAll command). */
        node.clearAllAcks = function() {
            if (node.ackRecords.size === 0) {
                return false;
            }
            node.ackRecords.clear();
            persist();
            return true;
        };

        // ------------------------------------------------------------------
        // Shared silence state — the coordination point between the widget
        // (sets silences from the GUI) and services (honor them during
        // escalation sweeps and notification delivery).
        // ------------------------------------------------------------------

        /** Lookup map key → silencedUntil (ms epoch). */
        node.getSilences = function() {
            return node.silenceRecords;
        };

        /**
         * Set a silence for a key. Returns the silencedUntil timestamp,
         * or null when minutes <= 0 (which also clears any existing
         * silence — same semantics as alarmCore.silence).
         */
        node.setSilence = function(key, minutes) {
            const now = utils.clock.now();
            const mins = Number(minutes);
            if (!isFinite(mins) || mins <= 0) {
                node.silenceRecords.delete(key);
                persist();
                return null;
            }
            const until = now + mins * 60 * 1000;
            node.silenceRecords.set(key, until);
            persist();
            return until;
        };

        /** Remove the silence for a key. Returns true when changed. */
        node.clearSilence = function(key) {
            if (!node.silenceRecords.has(key)) {
                return false;
            }
            node.silenceRecords.delete(key);
            persist();
            return true;
        };

        /**
         * Drop silences for keys (e.g., alarm cleared or re-triggered —
         * a fresh episode starts unsilenced). Returns true when changed.
         */
        node.clearSilences = function(keys) {
            let changed = false;
            for (const key of keys) {
                if (node.silenceRecords.delete(key)) {
                    changed = true;
                }
            }
            if (changed) {
                persist();
            }
            return changed;
        };

        /** Expire silences whose deadline has passed. Returns expired keys. */
        node.expireSilences = function() {
            const now = utils.clock.now();
            const expired = [];
            for (const [key, until] of node.silenceRecords) {
                if (until <= now) {
                    node.silenceRecords.delete(key);
                    expired.push(key);
                }
            }
            if (expired.length > 0) {
                persist();
            }
            return expired;
        };

        /** Replace the roster. Normalizes; invalid entries dropped. */
        node.setRoster = function(roster) {
            node.roster = alarmCore.normalizeRoster(roster);
            persist();
            return node.roster;
        };

        /** Replace notification prefs. Normalizes. */
        node.setPrefs = function(prefs) {
            node.prefs = alarmCore.normalizePrefs(prefs);
            persist();
            return node.prefs;
        };

        /** Replace the escalation policy (merged over defaults per priority). */
        node.setEscalation = function(policy) {
            if (policy && typeof policy === "object") {
                node.escalation = Object.assign(
                    JSON.parse(JSON.stringify(alarmCore.DEFAULT_ESCALATION)),
                    policy
                );
            }
            persist();
            return node.escalation;
        };

        node.getRoster = function() {
            return node.roster;
        };

        node.getPrefs = function() {
            return node.prefs;
        };

        node.getEscalation = function() {
            return node.escalation;
        };

        node.on("close", function(done) {
            // Final flush so last-moment acks are not lost.
            persist();
            done();
        });
    }
    RED.nodes.registerType("alarm-config", AlarmConfigNode);

    // --- HTTP Endpoint: List all alarms in a specific config ---
    // Route: /alarm-config/list/<ConfigID>
    RED.httpAdmin.get('/alarm-config/list/:configId', RED.auth.needsPermission('alarm-config.read'), function(req, res) {
        const configId = req.params.configId;

        // Find the alarm-config node
        const configNode = RED.nodes.getNode(configId);
        if (!configNode) {
            // Not deployed yet — return empty list so the editor can show a friendly message
            return res.json([]);
        }

        // Get all alarms from this config
        const alarms = configNode.getAll();

        // Sort by name
        alarms.sort((a, b) => a.name.localeCompare(b.name));

        res.json(alarms);
    });

    // --- HTTP Endpoint: Check if alarm exists ---
    // Route: /alarm-config/check/<ConfigID>/<AlarmName>/<CurrentNodeID>
    RED.httpAdmin.get('/alarm-config/check/:configId/:alarmName/:nodeId', RED.auth.needsPermission('alarm-config.read'), function(req, res) {
        const configId = req.params.configId;
        const alarmName = decodeURIComponent(req.params.alarmName);
        const checkNodeId = req.params.nodeId;

        // Find the alarm-config node
        const configNode = RED.nodes.getNode(configId);

        let entry = null;
        let result = "unavailable";
        let collision = false;

        if (!configNode) {
            // Config exists in editor but not deployed yet, or doesn't exist
            return res.json({ status: result, warning: "Configuration not deployed" });
        }

        // Check for the alarm — map is keyed by nodeId
        entry = configNode.lookup(checkNodeId);

        if (entry) {
            result = "assigned";
        } else {
            // Check if any other node has the same alarm name (name collision check)
            const allAlarms = configNode.getAll();
            const nameMatch = allAlarms.find(a => a.name === alarmName && a.nodeId !== checkNodeId);
            if (nameMatch) {
                collision = true;
                entry = nameMatch;
            }
        }

        if (collision) {
            result = "collision";
        } else if (!entry) {
            result = "available";
        }

        res.json({ status: result, details: entry });
    });

    // --- HTTP Endpoint: Master state (roster/prefs/acks) for admin tools ---
    // Route: /alarm-config/state/:configId
    RED.httpAdmin.get('/alarm-config/state/:configId', RED.auth.needsPermission('alarm-config.read'), function(req, res) {
        const configNode = RED.nodes.getNode(req.params.configId);
        if (!configNode) {
            return res.json({ error: "not deployed" });
        }
        res.json({
            roster: configNode.getRoster(),
            prefs: configNode.getPrefs(),
            escalation: configNode.getEscalation(),
            acks: Array.from(configNode.getPersistedAcks().entries())
        });
    });
};