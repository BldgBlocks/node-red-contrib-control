// =========================================================================
// Clock abstraction — the single source of time for all bldgblocks nodes.
//
// Nodes MUST use clock.now(), clock.setInterval(), and clock.setTimeout()
// instead of the globals. This lets the test harness (and future tools)
// swap in simulated time: an agent can play an 8-hour scenario in
// seconds, or replay a recorded schedule deterministically.
//
// The clock is a MODULE-LEVEL singleton (not per-RED) so it is shared
// across all nodes regardless of which RED instance they receive. This
// matters in tests where node-red-node-test-helper gives nodes a different
// RED than the test script uses. See docs/CLOCK.md for the full strategy.
// =========================================================================
let _clockSingleton = null;

module.exports = function(RED) {
    // Shared state across all nodes using this utils module
    // Registries set attached to RED object to ensure a true singleton
    // across multiple invocations of this module function.
    if (!RED._bldgblocks_registries) {
        RED._bldgblocks_registries = new Set();
    }
    const registries = RED._bldgblocks_registries;

    if (!_clockSingleton) {
        _clockSingleton = createClock();
    }
    const clock = _clockSingleton;
    // Also expose on RED for backward compatibility / introspection
    RED._bldgblocks_clock = clock;

    function createClock() {
        const real = {
            now: () => Date.now(),
            setInterval: (fn, ms) => setInterval(fn, ms),
            clearInterval: (id) => clearInterval(id),
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (id) => clearTimeout(id)
        };

        // Simulated-time state. Active only when mode === "simulated".
        let simNow = 0;
        let simTimerSeq = 0;
        const simTimers = new Map(); // id -> { at, ms, fn, interval }

        function runDueTimers() {
            // Run timers whose deadline has arrived, in deadline order.
            // Interval timers re-arm relative to their deadline (t.at += ms)
            // so missed ticks fire in a catch-up burst without drift.
            //
            // Each timer is visited at most once per advance() call: the
            // deadline is compared against the simNow snapshot taken when
            // advance() started, so a re-armed interval never re-fires
            // within the same burst. Callbacks observe the clock at the
            // deadline they were scheduled for (not the post-advance time),
            // matching how setInterval behaves in real time.
            const snapshot = simNow;
            let guard = 0;
            while (guard++ < 100000) {
                let next = null;
                for (const [id, t] of simTimers) {
                    if (t.at <= snapshot && (!next || t.at < next.t.at)) next = { id, t };
                }
                if (!next) break;
                const { id, t } = next;
                const observedAt = simNow;
                simNow = t.at;
                if (t.interval) {
                    t.at += t.ms;
                } else {
                    simTimers.delete(id);
                }
                t.fn();
                simNow = observedAt;
            }
            simNow = snapshot;
        }

        const api = {
            mode: "real",
            now: () => api.mode === "simulated" ? simNow : real.now(),
            setInterval: (fn, ms) => {
                if (api.mode !== "simulated") return real.setInterval(fn, ms);
                const id = ++simTimerSeq;
                simTimers.set(id, { at: simNow + ms, ms, fn, interval: true });
                return id;
            },
            clearInterval: (id) => {
                if (api.mode !== "simulated") return real.clearInterval(id);
                simTimers.delete(id);
            },
            setTimeout: (fn, ms) => {
                if (api.mode !== "simulated") return real.setTimeout(fn, ms);
                const id = ++simTimerSeq;
                simTimers.set(id, { at: simNow + ms, ms, fn, interval: false });
                return id;
            },
            clearTimeout: (id) => {
                if (api.mode !== "simulated") return real.clearTimeout(id);
                simTimers.delete(id);
            },

            // --- Simulation control API (test/agent use only) ---

            /** Start simulated time at an optional epoch (ms). */
            startSimulation: (startMs) => {
                api.stopSimulation();
                simNow = startMs || 0;
                api.mode = "simulated";
            },

            /** Advance simulated time by ms, firing due timers. */
            advance: (ms) => {
                if (api.mode !== "simulated") throw new Error("clock.advance() requires simulated mode");
                simNow += ms;
                runDueTimers();
            },

            /** Number of pending simulated timers. */
            pendingTimers: () => simTimers.size,

            /** Stop simulation and clear all simulated timers. */
            stopSimulation: () => {
                simTimers.clear();
                api.mode = "real";
            }
        };
        return api;
    }

    function registerRegistryNode(node) {
        registries.add(node);
        node.on("close", () => registries.delete(node));
    }

    function lookupPointMetadata(pointId) {
        const pid = parseInt(pointId);
        if (isNaN(pid)) return null;
        
        for (const reg of registries) {
            if (reg.points && reg.points.has(pid)) {
                return reg.points.get(pid);
            }
        }
        return null;
    }

    /**
     * Resolve a human-friendly name for a point ID.
     * Returns the registry metadata name/path if available, otherwise null.
     * Nodes can poll this to keep status labels current.
     */
    function getPointName(pointId) {
        const meta = lookupPointMetadata(pointId);
        if (!meta) return null;
        return meta.name || meta.path || null;
    }

    function requiresEvaluation(type) { return type === "flow" || type === "global" || type === "msg" || type === "jsonata"; }
    
    // Safe evaluation helper (promisified)
    function evaluateNodeProperty(value, type, node, msg) {
        return new Promise((resolve, reject) => {
            if (!requiresEvaluation(type)) {
                resolve(value); // Return raw value for static types
            } else {
                RED.util.evaluateNodeProperty(
                    value, type, node, msg, 
                    (err, result) => err ? reject(err) : resolve(result)
                );
            }
        });
    }

    function sendError(node, msg, done, text, pointId = null) {
        // Match setStatusError convention: red ring
        node.status({ fill: "red", shape: "ring", text: text });
        
        // Only attempt to send if a message object exists
        if (msg) {
            msg.status = { 
                code: "error", 
                pointId: pointId ?? msg.pointId ?? "unknown",
                message: text 
            };
            node.send(msg);
        }
        
        if (done) done();
    }

    function sendSuccess(node, msg, done, text, pointId, shape = "ring") {
        node.status({ fill: "blue", shape: shape, text: text });
        
        if (msg) {
            msg.status = { 
                code: "ok", 
                pointId: pointId, 
                message: text 
            };
            node.send(msg);
        }

        if (done) done();
    }

    function getGlobalState(node, path, store) {
        return new Promise((resolve, reject) => {
            node.context().global.get(path, store, (err, data) => {
                if (err) reject(err);
                else resolve(data);
            });
        });
    }

    function setGlobalState(node, path, store, value) {
        return new Promise((resolve, reject) => {
            node.context().global.set(path, value, store, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    function getHighestPriority(state) {
        let value = state.defaultValue;
        let priority = 'default';

        // Check priorities 1-16 first (highest)
        for (let i = 1; i <= 16; i++) {
            // Check strictly for undefined/null, allow 0 or false
            if (state.priority[i] !== undefined && state.priority[i] !== null) {
                value = state.priority[i];
                priority = String(i);
                return { value, priority };
            }
        }

        // Fall through to fallback slot if no priority is set
        if (state.fallback !== undefined && state.fallback !== null) {
            value = state.fallback;
            priority = 'fallback';
            return { value, priority };
        }

        // Finally fall back to default
        return { value, priority };
    }

    // ============================================================================
    // Status Helper Functions
    // ============================================================================
    // Simplified status reporting with consistent fill/shape/text protocol
    // Usage: utils.setStatusOK(node, "sum: 42.5");

    function setStatusOK(node, text) {
        node.status({ fill: "green", shape: "dot", text });
    }

    function setStatusChanged(node, text) {
        node.status({ fill: "blue", shape: "dot", text });
    }

    function setStatusUnchanged(node, text) {
        node.status({ fill: "blue", shape: "ring", text });
    }

    function setStatusError(node, text) {
        node.status({ fill: "red", shape: "ring", text });
    }

    function setStatusWarn(node, text) {
        node.status({ fill: "yellow", shape: "ring", text });
    }

    function setStatusBusy(node, text = "busy - dropped msg") {
        node.status({ fill: "yellow", shape: "ring", text });
    }

    // ============================================================================
    // Numeric Parsing Helpers
    // ============================================================================
    // IMPORTANT: Never use `parseFloat(x) || fallback` — a legitimate value of 0
    // is falsy and would be clobbered by the fallback. Use these helpers instead.

    /**
     * Parse a float, returning fallback for NaN/undefined/null (0 is preserved).
     * @param {*} v - Value to parse
     * @param {number} fallback - Value to return if parsing fails
     * @returns {number}
     */
    function num(v, fallback) {
        const n = parseFloat(v);
        return isNaN(n) ? fallback : n;
    }

    /**
     * Parse an integer, returning fallback for NaN/undefined/null (0 is preserved).
     * @param {*} v - Value to parse
     * @param {number} fallback - Value to return if parsing fails
     * @returns {number}
     */
    function int(v, fallback) {
        const n = parseInt(v, 10);
        return isNaN(n) ? fallback : n;
    }

    // Upper bound for dynamic slot allocation. Prevents a malformed message
    // (e.g., {context:"slots", payload: 1e9}) from allocating a huge array.
    const MAX_SLOTS = 64;

    /**
     * Validate a requested slot count for "slots" context messages.
     * @param {*} v - Requested slot count
     * @returns {Object} {valid: boolean, slots: number|null, error: string|null}
     */
    function validateSlotCount(v) {
        const n = parseInt(v, 10);
        if (isNaN(n) || n < 1 || n > MAX_SLOTS) {
            return { valid: false, slots: null, error: `invalid slots (1-${MAX_SLOTS})` };
        }
        return { valid: true, slots: n, error: null };
    }

    // ============================================================================
    // Validation Helper Functions
    // ============================================================================
    // Common validation patterns used across control blocks

    /**
     * Validate that msg exists and contains required properties
     * @param {Object} msg - The message object to validate
     * @param {string[]} requiredProps - Array of required property names (e.g., ["payload"])
     * @returns {boolean} true if valid, false otherwise
     */
    function validateMessage(msg, requiredProps = []) {
        if (!msg || typeof msg !== 'object') {
            return false;
        }
        return requiredProps.every(prop => msg.hasOwnProperty(prop));
    }

    /**
     * Validate and parse numeric payload
     * @param {*} payload - The payload to validate
     * @param {Object} options - Validation options {min, max, allowZero}
     * @returns {Object} {valid: boolean, value: number|null, error: string|null}
     */
    function validateNumericPayload(payload, options = {}) {
        const { min = -Infinity, max = Infinity, allowZero = true } = options;
        
        if (payload === null || payload === undefined) {
            return { valid: false, value: null, error: "missing payload" };
        }

        const value = parseFloat(payload);
        
        if (!Number.isFinite(value)) {
            return { valid: false, value: null, error: "invalid numeric payload" };
        }

        if (!allowZero && value === 0) {
            return { valid: false, value: null, error: "payload cannot be zero" };
        }

        if (value < min || value > max) {
            return { valid: false, value: null, error: `payload out of range [${min}, ${max}]` };
        }

        return { valid: true, value, error: null };
    }

    /**
     * Validate slot index for multi-slot blocks
     * @param {string|number} slotId - The slot identifier (e.g., "in1", "in2")
     * @param {number} maxSlots - Maximum number of slots available
     * @returns {Object} {valid: boolean, index: number|null, error: string|null}
     */
    function validateSlotIndex(slotId, maxSlots) {
        if (!slotId) {
            return { valid: false, index: null, error: "missing slot identifier" };
        }

        // Handle numeric string (e.g., "1") or prefixed (e.g., "in1")
        let indexStr = slotId;
        if (typeof slotId === 'string' && slotId.match(/^[a-z]+(\d+)$/i)) {
            indexStr = slotId.match(/\d+/)[0];
        }

        const index = parseInt(indexStr, 10);

        if (isNaN(index)) {
            return { valid: false, index: null, error: `invalid slot index: ${slotId}` };
        }

        if (index < 1 || index > maxSlots) {
            return { valid: false, index: null, error: `slot out of range [1, ${maxSlots}]` };
        }

        return { valid: true, index, error: null };
    }

    /**
     * Validate boolean payload
     * @param {*} payload - The payload to validate
     * @returns {Object} {valid: boolean, value: boolean|null, error: string|null}
     */
    function validateBoolean(payload) {
        if (payload === null || payload === undefined) {
            return { valid: false, value: null, error: "missing boolean payload" };
        }

        if (typeof payload === 'boolean') {
            return { valid: true, value: payload, error: null };
        }

        if (typeof payload === 'string') {
            const lower = payload.toLowerCase();
            if (lower === 'true' || lower === '1' || lower === 'on') {
                return { valid: true, value: true, error: null };
            }
            if (lower === 'false' || lower === '0' || lower === 'off') {
                return { valid: true, value: false, error: null };
            }
        }

        if (typeof payload === 'number') {
            return { valid: true, value: payload !== 0, error: null };
        }

        return { valid: false, value: null, error: "invalid boolean payload" };
    }

    /**
     * Validate a "tagged" context message (msg.context + msg.payload pattern).
     * Sets node status on failure so callers can simply return.
     * @param {Object} node - The node instance
     * @param {Object} msg - The message object
     * @returns {Object} {valid: boolean, context: string|null, payload: *|null, error: string|null}
     */
    function validateTaggedMsg(node, msg) {
        if (!msg || typeof msg !== 'object') {
            setStatusError(node, "invalid message");
            return { valid: false, context: null, payload: null, error: "invalid message" };
        }
        if (!msg.hasOwnProperty("context")) {
            setStatusError(node, "missing context");
            return { valid: false, context: null, payload: null, error: "missing context" };
        }
        if (typeof msg.context !== "string") {
            setStatusError(node, "invalid context");
            return { valid: false, context: null, payload: null, error: "invalid context" };
        }
        if (!msg.hasOwnProperty("payload")) {
            setStatusError(node, `missing payload for ${msg.context}`);
            return { valid: false, context: msg.context, payload: null, error: "missing payload" };
        }
        return { valid: true, context: msg.context, payload: msg.payload, error: null };
    }

    // ============================================================================
    // Typed-input evaluation helpers
    // ============================================================================
    // Promise-based wrappers around evaluateNodeProperty with type coercion and
    // fallback. These replace the per-node evalNumeric/evalBool/evalEnum copies
    // that were duplicated across changeover-block, tstat-block, pid-block, etc.

    /**
     * Evaluate a config value and coerce to number, returning fallback on failure.
     * @param {*} configValue - Raw config value
     * @param {string} configType - Node-RED property type (e.g. "num", "msg.payload")
     * @param {number} fallback - Value to return on failure
     * @param {Object} [msg] - Message context for msg/jsonata types
     * @param {Object} [node] - Node instance for flow/global types
     * @returns {Promise<number>}
     */
    function evalNumeric(configValue, configType, fallback, msg, node) {
        return evaluateNodeProperty(configValue, configType, node, msg)
            .then(val => {
                const n = parseFloat(val);
                return isNaN(n) ? fallback : n;
            })
            .catch(() => fallback);
    }

    /**
     * Evaluate a config value and coerce to boolean, returning fallback on failure.
     * @param {*} configValue - Raw config value
     * @param {string} configType - Node-RED property type
     * @param {boolean} fallback - Value to return on failure
     * @param {Object} [msg] - Message context for msg/jsonata types
     * @param {Object} [node] - Node instance for flow/global types
     * @returns {Promise<boolean>}
     */
    function evalBool(configValue, configType, fallback, msg, node) {
        return evaluateNodeProperty(configValue, configType, node, msg)
            .then(val => {
                if (typeof val === "boolean") return val;
                if (val === "true") return true;
                if (val === "false") return false;
                return fallback;
            })
            .catch(() => fallback);
    }

    /**
     * Evaluate a config value and check membership in an allowed set.
     * @param {*} configValue - Raw config value
     * @param {string} configType - Node-RED property type
     * @param {string[]} allowed - Allowed values
     * @param {string} fallback - Value to return on failure
     * @param {Object} [msg] - Message context for msg/jsonata types
     * @param {Object} [node] - Node instance for flow/global types
     * @returns {Promise<string>}
     */
    function evalEnum(configValue, configType, allowed, fallback, msg, node) {
        return evaluateNodeProperty(configValue, configType, node, msg)
            .then(val => allowed.includes(val) ? val : fallback)
            .catch(() => fallback);
    }

    /**
     * Validate integer within range
     * @param {*} payload - The payload to validate
     * @param {Object} options - Validation options {min, max}
     * @returns {Object} {valid: boolean, value: number|null, error: string|null}
     */
    function validateIntRange(payload, options = {}) {
        const { min = -Infinity, max = Infinity } = options;

        if (payload === null || payload === undefined) {
            return { valid: false, value: null, error: "missing payload" };
        }

        const value = parseInt(payload, 10);

        if (isNaN(value)) {
            return { valid: false, value: null, error: "invalid integer payload" };
        }

        if (value < min || value > max) {
            return { valid: false, value: null, error: `value out of range [${min}, ${max}]` };
        }

        return { valid: true, value, error: null };
    }

    /**
     * Shared phase engine for the wave blocks (sine, triangle, sawtooth).
     * Owns limits/period/phase state, context handling, and time-based
     * phase advancement. Each block supplies a shape function mapping
     * phase [0,1) to a normalized value [0,1].
     *
     * @param {Object} node - Node-RED node instance
     * @param {Object} config - Node config (lowerLimit, upperLimit, period, periodUnits)
     * @param {function(number): number} shapeFn - maps phase [0,1) to [0,1]
     * @returns {Object} engine with handleContext(msg) and tick() methods
     */
    function createWaveEngine(node, config, shapeFn) {
        const engine = {
            lowerLimit: parseFloat(config.lowerLimit),
            upperLimit: parseFloat(config.upperLimit),
            period: num(config.period, 10) * (config.periodUnits === "minutes" ? 60000 : config.periodUnits === "seconds" ? 1000 : 1),
            periodUnits: config.periodUnits || "seconds",
            lastExecution: clock.now(),
            phase: 0
        };

        function validateLimits() {
            if (isNaN(engine.lowerLimit) || isNaN(engine.upperLimit) || !isFinite(engine.lowerLimit) || !isFinite(engine.upperLimit)) {
                engine.lowerLimit = 0;
                engine.upperLimit = 100;
                setStatusError(node, "invalid limits");
            } else if (engine.lowerLimit > engine.upperLimit) {
                engine.upperLimit = engine.lowerLimit;
                setStatusError(node, "invalid limits");
            }
        }

        function validatePeriod() {
            if (isNaN(engine.period) || engine.period <= 0 || !isFinite(engine.period)) {
                engine.period = 10000;
                engine.periodUnits = "milliseconds";
                setStatusError(node, "invalid period");
            }
        }

        validateLimits();
        validatePeriod();

        /**
         * Handle a tagged context message. Returns true if the message was
         * a context message (handled or error reported), false otherwise.
         */
        engine.handleContext = function(msg, send, done) {
            if (!msg.hasOwnProperty("payload")) {
                setStatusError(node, `missing payload for ${msg.context}`);
                if (done) done();
                return true;
            }
            if (typeof msg.context !== "string") {
                setStatusError(node, "invalid context");
                if (done) done();
                return true;
            }
            if (msg.context === "reset") {
                const boolVal = validateBoolean(msg.payload);
                if (!boolVal.valid) {
                    setStatusError(node, boolVal.error);
                    if (done) done();
                    return true;
                }
                if (boolVal.value === true) {
                    engine.phase = 0;
                    engine.lastExecution = clock.now();
                    setStatusOK(node, "phase reset");
                }
                if (done) done();
                return true;
            }
            const value = parseFloat(msg.payload);
            if (isNaN(value) || !isFinite(value)) {
                setStatusError(node, `invalid ${msg.context}`);
                if (done) done();
                return true;
            }
            switch (msg.context) {
                case "lowerLimit":
                    engine.lowerLimit = value;
                    if (engine.lowerLimit > engine.upperLimit) {
                        engine.upperLimit = engine.lowerLimit;
                        setStatusOK(node, `lower: ${engine.lowerLimit.toFixed(2)}, upper adjusted to ${engine.upperLimit.toFixed(2)}`);
                    } else {
                        setStatusOK(node, `lower: ${engine.lowerLimit.toFixed(2)}`);
                    }
                    break;
                case "upperLimit":
                    engine.upperLimit = value;
                    if (engine.upperLimit < engine.lowerLimit) {
                        engine.lowerLimit = engine.upperLimit;
                        setStatusOK(node, `upper: ${engine.upperLimit.toFixed(2)}, lower adjusted to ${engine.lowerLimit.toFixed(2)}`);
                    } else {
                        setStatusOK(node, `upper: ${engine.upperLimit.toFixed(2)}`);
                    }
                    break;
                case "period": {
                    const multiplier = msg.units === "minutes" ? 60000 : msg.units === "seconds" ? 1000 : 1;
                    const periodMs = value * multiplier;
                    if (periodMs <= 0) {
                        setStatusError(node, "invalid period");
                        if (done) done();
                        return true;
                    }
                    engine.period = periodMs;
                    engine.periodUnits = msg.units || "milliseconds";
                    setStatusOK(node, `period: ${engine.period.toFixed(2)} ms`);
                    break;
                }
                default:
                    setStatusWarn(node, "unknown context");
                    if (done) done("Unknown context");
                    return true;
            }
            if (done) done();
            return true;
        };

        /**
         * Advance phase by elapsed time and compute the wave output value.
         * Preserves the incoming message (only payload is overwritten).
         */
        engine.tick = function(msg, send) {
            const now = clock.now();
            const deltaTime = (now - engine.lastExecution) / 1000; // Seconds
            engine.lastExecution = now;

            if (engine.period <= 0) {
                setStatusOK(node, `out: ${engine.lowerLimit.toFixed(2)}, phase: ${engine.phase.toFixed(2)}`);
                msg.payload = engine.lowerLimit;
                send(msg);
                return;
            }

            engine.phase = (engine.phase + deltaTime / (engine.period / 1000)) % 1;

            const amplitude = engine.upperLimit - engine.lowerLimit;
            const value = engine.lowerLimit + amplitude * shapeFn(engine.phase);

            setStatusOK(node, `out: ${value.toFixed(2)}, phase: ${engine.phase.toFixed(2)}`);
            msg.payload = value;
            send(msg);
        };

        return engine;
    }

    // Wave shape functions: phase [0,1) -> normalized [0,1]
    const waveShapes = {
        sine: phase => (Math.sin(2 * Math.PI * phase) + 1) / 2,
        triangle: phase => phase < 0.5 ? 2 * phase : 2 * (1 - phase),
        sawtooth: phase => phase
    };

    // Usage:
    // const utils = require('./utils')(RED);

    return {
        requiresEvaluation,
        evaluateNodeProperty,
        num,
        int,
        sendError,
        sendSuccess,
        getGlobalState,
        setGlobalState,
        getHighestPriority,
        setStatusOK,
        setStatusChanged,
        setStatusUnchanged,
        setStatusError,
        setStatusWarn,
        setStatusBusy,
        MAX_SLOTS,
        validateSlotCount,
        validateTaggedMsg,
        evalNumeric,
        evalBool,
        evalEnum,
        validateMessage,
        validateNumericPayload,
        validateSlotIndex,
        validateBoolean,
        validateIntRange,
        registerRegistryNode,
        lookupPointMetadata,
        getPointName,
        createWaveEngine,
        waveShapes,
        clock
    };
}