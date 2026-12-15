// =========================================================================
// alarm-core — pure alarm management logic, no Node-RED dependencies.
//
// Mirrors the scheduler package's lib/scheduler-core.js pattern: every
// function here is pure (or near-pure, taking an explicit `now` timestamp)
// so the whole state machine is unit-testable without spinning up
// Node-RED. Timers live in the nodes and go through utils.clock.
//
// Responsibilities:
//   - Alarm key derivation (topic:nodeId)
//   - Ack / silence state machine (active → acked → cleared, orthogonal
//     silencedUntil)
//   - Escalation ladder evaluation (priority → tier schedule)
//   - Roster + notification preference normalization
//   - Anti-spam gate (dedupe, rate limit with coalescing, storm detection)
//   - Notification plan building (Apprise mode / Direct mode share format)
// =========================================================================

"use strict";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PRIORITIES = ["urgent", "high", "normal", "low"];

const DEFAULT_ESCALATION = {
    // Each priority maps to an ordered ladder of steps. A step fires when
    // the alarm has been unacknowledged for `afterMs` since trigger.
    // `tier` selects which roster tier receives it.
    urgent: [
        { tier: 1, afterMs: 0, repeatMs: 15 * 60 * 1000 },
        { tier: 2, afterMs: 30 * 60 * 1000, repeatMs: 30 * 60 * 1000 },
        { tier: 3, afterMs: 60 * 60 * 1000, repeatMs: 60 * 60 * 1000 }
    ],
    high: [
        { tier: 1, afterMs: 0, repeatMs: 30 * 60 * 1000 }
    ],
    normal: [
        { tier: 1, afterMs: 0, repeatMs: 0 }
    ],
    low: []
};

const DEFAULT_GATE = {
    // Per-topic rate limit: at most `max` notifications per `windowMs`,
    // excess coalesced into a single summary sent when the window closes.
    rateLimitMax: 5,
    rateLimitWindowMs: 5 * 60 * 1000,
    // Storm detection: `stormCount` distinct alarm keys firing within
    // `stormWindowMs` is treated as a broken feed, not real events.
    stormCount: 10,
    stormWindowMs: 60 * 1000
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isFiniteNumber(v) {
    return typeof v === "number" && isFinite(v);
}

function numOr(v, fallback) {
    const n = Number(v);
    return isFinite(n) ? n : fallback;
}

function strOr(v, fallback) {
    return (typeof v === "string" && v.trim() !== "") ? v.trim() : fallback;
}

function cloneJson(v) {
    return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

// ---------------------------------------------------------------------------
// Alarm keys
// ---------------------------------------------------------------------------

/**
 * Derive the stable alarm key for an event. Matches the convention already
 * used by alarm-service: `topic:nodeId` when both exist, else topic,
 * else "alarm".
 */
function alarmKey(eventData) {
    const topicKey = (eventData && eventData.topic) || "alarm";
    if (eventData && eventData.nodeId) {
        return `${topicKey}:${eventData.nodeId}`;
    }
    return topicKey;
}

// ---------------------------------------------------------------------------
// Ack / silence state machine
// ---------------------------------------------------------------------------

/**
 * Create an empty alarm record for a key.
 */
function createRecord(key, eventData, now) {
    return {
        key,
        state: true,
        acknowledged: false,
        ackBy: null,
        ackAt: null,
        silencedUntil: null,
        triggeredAt: now,
        clearedAt: null,
        lastEvent: cloneJson(eventData)
    };
}

/**
 * Apply an incoming alarm event to the records map (mutates `records`).
 * Returns { record, transition } where transition is "triggered",
 * "cleared", or null (no state change).
 *
 * Ack state is preserved across re-triggers of the same key only within
 * the same active episode. A fresh trigger ALWAYS starts unacknowledged:
 * a stale persisted ack from a previous episode must never resurrect
 * itself (the master clears persisted acks on clear/trigger transitions).
 * `persistedAcks` is accepted for call-signature compatibility but is
 * intentionally not consulted.
 */
function applyEvent(records, eventData, now, persistedAcks) {
    const key = alarmKey(eventData);
    let record = records.get(key);

    if (eventData.state === true) {
        if (record && record.state === true) {
            // Already active: refresh data, keep ack/silence state.
            record.lastEvent = cloneJson(eventData);
            return { record, transition: null };
        }
        record = createRecord(key, eventData, now);
        records.set(key, record);
        return { record, transition: "triggered" };
    }

    // state === false
    if (record && record.state === true) {
        record.state = false;
        record.clearedAt = now;
        record.lastEvent = cloneJson(eventData);
        return { record, transition: "cleared" };
    }
    return { record: record || null, transition: null };
}

/**
 * Acknowledge an alarm. Returns true if the record existed and was
 * unacknowledged (i.e., something actually changed).
 */
function acknowledge(records, key, user, now) {
    const record = records.get(key);
    if (!record || record.state !== true || record.acknowledged) {
        return false;
    }
    record.acknowledged = true;
    record.ackBy = user || "unknown";
    record.ackAt = now;
    return true;
}

/**
 * Silence an alarm for `minutes`. Returns the silencedUntil timestamp,
 * or null if the key is unknown.
 */
function silence(records, key, minutes, now) {
    const record = records.get(key);
    if (!record) {
        return null;
    }
    const mins = numOr(minutes, 0);
    if (mins <= 0) {
        record.silencedUntil = null;
        return null;
    }
    record.silencedUntil = now + mins * 60 * 1000;
    return record.silencedUntil;
}

/**
 * Remove the silence from an alarm. Returns true if changed.
 */
function unsilence(records, key) {
    const record = records.get(key);
    if (!record || record.silencedUntil === null) {
        return false;
    }
    record.silencedUntil = null;
    return true;
}

/**
 * Expire silences whose deadline has passed. Returns array of keys whose
 * silence just expired (for status refresh / GUI sync).
 */
function expireSilences(records, now) {
    const expired = [];
    for (const [key, record] of records) {
        if (record.silencedUntil !== null && record.silencedUntil <= now) {
            record.silencedUntil = null;
            expired.push(key);
        }
    }
    return expired;
}

/**
 * Prune records that are cleared and older than `maxAgeMs` (default 1 hour
 * — the "recently cleared" window the GUI shows). Also prunes ack records
 * for keys no longer active (orphans are simply removed, per plan).
 */
function pruneRecords(records, now, maxAgeMs) {
    const maxAge = numOr(maxAgeMs, 60 * 60 * 1000);
    const pruned = [];
    for (const [key, record] of records) {
        if (record.state === false && record.clearedAt !== null &&
                now - record.clearedAt > maxAge) {
            records.delete(key);
            pruned.push(key);
        }
    }
    return pruned;
}

// ---------------------------------------------------------------------------
// Escalation ladder
// ---------------------------------------------------------------------------

/**
 * Compute the escalation level an alarm has reached at `now`.
 * Level 0 = initial notification only. Level N = ladder step N-1 has fired.
 * Returns null when the priority has no ladder (e.g., "low").
 */
function escalationLevelFor(record, now, escalationPolicy) {
    if (!record || record.state !== true || record.acknowledged) {
        return null;
    }
    const policy = (escalationPolicy && escalationPolicy[recordPriority(record)]) || [];
    if (!policy.length) {
        return null;
    }
    const age = now - record.triggeredAt;
    let level = 0;
    for (let i = 0; i < policy.length; i++) {
        if (age >= policy[i].afterMs) {
            level = i + 1;
        }
    }
    return level;
}

function recordPriority(record) {
    return (record.lastEvent && record.lastEvent.priority) || "normal";
}

/**
 * Determine which ladder steps are due to fire at `now` for a record.
 * Returns an array of { tier, stepIndex, repeat } — empty when nothing
 * is due. `lastFired` is the record's map of stepIndex → last-fired-now.
 */
function dueEscalationSteps(record, now, escalationPolicy, lastFired, rule) {
    if (!record || record.state !== true || record.acknowledged) {
        return [];
    }
    // A resolved rule with a custom ladder replaces the global schedule.
    const policy = (rule && Array.isArray(rule.ladder) && rule.ladder.length > 0)
        ? rule.ladder
        : ((escalationPolicy && escalationPolicy[recordPriority(record)]) || []);
    const due = [];
    for (let i = 0; i < policy.length; i++) {
        const step = policy[i];
        const age = now - record.triggeredAt;
        if (age < step.afterMs) {
            continue;
        }
        // `undefined` = never fired; 0 is a valid timestamp (alarm triggered
        // at t=0), so never use || 0 or falsy checks here.
        const fired = lastFired ? lastFired.get(i) : undefined;
        if (fired === undefined) {
            due.push({ tier: step.tier, stepIndex: i, repeat: false });
        } else if (step.repeatMs > 0 && now - fired >= step.repeatMs) {
            due.push({ tier: step.tier, stepIndex: i, repeat: true });
        }
    }
    return due;
}

// ---------------------------------------------------------------------------
// Roster + preferences normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a roster array. Each member: { id, name, tier, targets }.
 * - tier: 1..3 (1 = first responder). Clamped.
 * - targets: array of Apprise-compatible URL strings (or empty).
 * Invalid entries are dropped; duplicate ids keep the first.
 */
function normalizeRoster(roster) {
    if (!Array.isArray(roster)) {
        return [];
    }
    const seen = new Set();
    const out = [];
    for (const entry of roster) {
        if (!entry || typeof entry !== "object") continue;
        const id = strOr(entry.id, "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const tier = Math.min(3, Math.max(1, Math.round(numOr(entry.tier, 1))));
        const targets = Array.isArray(entry.targets)
            ? entry.targets.filter(t => typeof t === "string" && t.trim() !== "").map(t => t.trim())
            : [];
        out.push({
            id,
            name: strOr(entry.name, id),
            tier,
            targets,
            quietHours: normalizeQuietHours(entry.quietHours)
        });
    }
    return out;
}

/**
 * Normalize quiet hours: { start: "22:00", end: "06:00", exceptPriorities: ["urgent"] }
 * Returns null when unset/invalid.
 */
function normalizeQuietHours(qh) {
    if (!qh || typeof qh !== "object") return null;
    const start = strOr(qh.start, "");
    const end = strOr(qh.end, "");
    if (!/^\d{2}:\d{2}$/.test(start) || !/^\d{2}:\d{2}$/.test(end)) {
        return null;
    }
    const exceptPriorities = Array.isArray(qh.exceptPriorities)
        ? qh.exceptPriorities.filter(p => PRIORITIES.includes(p))
        : [];
    return { start, end, exceptPriorities };
}

/**
 * Is `now` (a Date or ms timestamp) inside the quiet hours window?
 * Windows may wrap midnight (start > end).
 */
function inQuietHours(qh, now) {
    if (!qh) return false;
    const d = now instanceof Date ? now : new Date(now);
    const minutes = d.getHours() * 60 + d.getMinutes();
    const [sh, sm] = qh.start.split(":").map(Number);
    const [eh, em] = qh.end.split(":").map(Number);
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (startMin <= endMin) {
        return minutes >= startMin && minutes < endMin;
    }
    // Wraps midnight.
    return minutes >= startMin || minutes < endMin;
}

/**
 * Normalize one notification rule. A rule is a purposeful override set:
 *   { name, match, minPriority, escalateTier, bypassQuietHours, ladder }
 * - match: keyword string (default "") — when non-empty, the rule only
 *   matches alarms whose title contains the keyword (case-insensitive
 *   substring). Empty = match any alarm on the topic.
 * - minPriority: priority floor (default "low" = notify at all priorities).
 * - escalateTier: 1..3 or null — ADD a tier to the initial notification.
 *   "Escalate to tier 2 immediately" = tier 1 gets the normal initial
 *   notification AND tier 2 is notified right away; the escalation ladder
 *   continues normally from there. (null = tier 1 only.)
 * - bypassQuietHours: boolean — when true, matched notifications ignore
 *   per-member quiet hours.
 * - ladder: array of { tier, afterMs, repeatMs } or null — replaces the
 *   global per-priority escalation schedule for matching events.
 * Missing/invalid fields fall back to safe defaults (no override).
 */
function normalizeRule(rule, index) {
    const r = (rule && typeof rule === "object") ? rule : {};
    return {
        name: (typeof r.name === "string" && r.name.trim() !== "") ? r.name.trim() : ("rule " + ((index || 0) + 1)),
        match: (typeof r.match === "string") ? r.match.trim() : "",
        minPriority: PRIORITIES.includes(r.minPriority) ? r.minPriority : "low",
        escalateTier: normalizeTier(r.escalateTier),
        bypassQuietHours: r.bypassQuietHours === true,
        ladder: normalizeLadder(r.ladder)
    };
}

/** Normalize a tier value: 1..3 integer, or null when unset/invalid. */
function normalizeTier(tier) {
    const n = Number(tier);
    if (!Number.isFinite(n)) return null;
    const t = Math.round(n);
    return (t >= 1 && t <= 3) ? t : null;
}

/**
 * Normalize a full escalation policy: { priority → ladder }. Each priority
 * key must be a known priority; each ladder is normalized via
 * normalizeLadder (invalid steps dropped, tiers clamped, delays >= 0).
 * Unknown keys are dropped; missing priorities simply have no ladder.
 * Used to sanitize persisted escalation state on restore.
 */
function normalizeEscalation(policy) {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
        return {};
    }
    const out = {};
    for (const priority of PRIORITIES) {
        const ladder = normalizeLadder(policy[priority]);
        if (ladder) {
            out[priority] = ladder;
        }
    }
    return out;
}

/**
 * Normalize an escalation ladder: array of { tier, afterMs, repeatMs }.
 * Returns null when absent/invalid (meaning "use the default ladder").
 * Each step is clamped: tier 1..3, afterMs/repeatMs >= 0.
 */
function normalizeLadder(ladder) {
    if (!Array.isArray(ladder) || ladder.length === 0) return null;
    const steps = [];
    for (const step of ladder) {
        if (!step || typeof step !== "object") continue;
        const tier = normalizeTier(step.tier);
        if (tier === null) continue;
        const afterMs = Math.max(0, Number(step.afterMs) || 0);
        const repeatMs = Math.max(0, Number(step.repeatMs) || 0);
        steps.push({ tier, afterMs, repeatMs });
    }
    return steps.length > 0 ? steps : null;
}

/**
 * Normalize notification preferences: { [topic]: [ rule, rule, ... ] }.
 * Each topic holds an ordered list of rules; a topic may have several
 * (e.g. a low-floor rule and an urgent-floor rule with overrides). Legacy
 * single-rule objects ({ topic: { minPriority, ... } }) are accepted and
 * wrapped into a one-element array. Unknown topics are kept as-is
 * (user-defined).
 */
function normalizePrefs(prefs) {
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
        return {};
    }
    const out = {};
    for (const [topic, value] of Object.entries(prefs)) {
        if (!value) continue;
        if (Array.isArray(value)) {
            const rules = value.map((r, i) => normalizeRule(r, i));
            if (rules.length > 0) out[topic] = rules;
        } else if (typeof value === "object") {
            // Legacy single-rule shape.
            out[topic] = [normalizeRule(value, 0)];
        }
    }
    return out;
}

/**
 * Resolve the effective rule for an event. A topic's rule list is scanned
 * for the most specific match: the rule with the HIGHEST minPriority that
 * the event's priority meets (minPriority <= priority) AND whose keyword
 * (if any) appears in the alarm title (case-insensitive substring; empty
 * keyword matches any alarm). Ties keep the first-declared rule. Falls
 * back to the wildcard "*" topic, then to defaults. Returns the matched
 * rule { name, match, minPriority, escalateTier, bypassQuietHours, ladder }.
 */
function resolvePrefs(prefs, eventData) {
    const topic = (eventData && eventData.topic) || "";
    const priority = (eventData && eventData.priority) || "normal";
    const eventRank = priorityRank(priority);
    const title = ((eventData && eventData.title) || "").toLowerCase();

    function pick(rules) {
        if (!Array.isArray(rules) || rules.length === 0) return null;
        let best = null;
        let bestRank = -1;
        for (const rule of rules) {
            const ruleRank = priorityRank(rule.minPriority);
            // Rule applies when its floor is at or below the event priority.
            if (ruleRank > eventRank) continue;
            // Keyword filter: a non-empty keyword must appear in the title.
            const kw = (rule.match || "").toLowerCase();
            if (kw !== "" && title.indexOf(kw) === -1) continue;
            if (ruleRank > bestRank) {
                best = rule;
                bestRank = ruleRank;
            }
        }
        return best;
    }

    const matched = pick(prefs[topic]);
    if (matched) {
        return matched;
    }
    // Fallback: any topic entry marked as the wildcard "*", then defaults.
    const wildcard = pick(prefs["*"]);
    if (wildcard) {
        return wildcard;
    }
    return { name: "default", match: "", minPriority: "low", escalateTier: null, bypassQuietHours: false, ladder: null };
}

/**
 * Priority rank helper: urgent=3, high=2, normal=1, low=0.
 */
function priorityRank(priority) {
    const idx = PRIORITIES.indexOf(priority);
    return idx === -1 ? 0 : PRIORITIES.length - 1 - idx;
}

// ---------------------------------------------------------------------------
// Anti-spam gate
// ---------------------------------------------------------------------------

/**
 * Create gate state. Pure data structure; all functions below take it
 * explicitly so tests can drive it with simulated time.
 */
function createGateState(gateConfig) {
    const cfg = Object.assign({}, DEFAULT_GATE, gateConfig || {});
    return {
        cfg,
        // key → last notification timestamp (dedupe per transition handled
        // by caller; this guards repeat/escalation sends)
        lastSentByKey: new Map(),
        // topic → { windowStart, count, pending: [summaries] }
        windows: new Map(),
        // storm tracking: array of { key, at } within the storm window
        stormEvents: [],
        stormDeclaredAt: null
    };
}

/**
 * Normalize a partial gate config from node settings.
 */
function normalizeGateConfig(config) {
    if (!config || typeof config !== "object") {
        return Object.assign({}, DEFAULT_GATE);
    }
    return {
        rateLimitMax: Math.max(1, Math.round(numOr(config.rateLimitMax, DEFAULT_GATE.rateLimitMax))),
        rateLimitWindowMs: Math.max(1000, numOr(config.rateLimitWindowMs, DEFAULT_GATE.rateLimitWindowMs)),
        stormCount: Math.max(2, Math.round(numOr(config.stormCount, DEFAULT_GATE.stormCount))),
        stormWindowMs: Math.max(1000, numOr(config.stormWindowMs, DEFAULT_GATE.stormWindowMs))
    };
}

/**
 * Decide whether a notification for `eventData` should be delivered, and
 * mutate gate state accordingly. Returns:
 *   { deliver: bool, reason: string, coalesced: [eventData...] }
 *
 * `reason` is one of: "ok", "deduped", "rate-limited", "coalesced-summary",
 * "storm-suppressed", "storm-declared".
 *
 * The caller is responsible for transition dedupe (only call this on
 * actual state transitions and due escalations); the gate handles volume.
 */
function gateCheck(gate, eventData, now) {
    const key = alarmKey(eventData);
    const topic = eventData.topic || "alarm";

    // --- Storm detection -------------------------------------------------
    gate.stormEvents = gate.stormEvents.filter(e => now - e.at < gate.cfg.stormWindowMs);
    const distinctKeys = new Set(gate.stormEvents.map(e => e.key));
    if (!distinctKeys.has(key)) {
        gate.stormEvents.push({ key, at: now });
    }
    const distinctCount = new Set(gate.stormEvents.map(e => e.key)).size;

    if (gate.stormDeclaredAt !== null && now - gate.stormDeclaredAt < gate.cfg.stormWindowMs * 5) {
        // Storm already declared and still within suppression hold.
        return { deliver: false, reason: "storm-suppressed", coalesced: [] };
    }
    if (distinctCount >= gate.cfg.stormCount) {
        gate.stormDeclaredAt = now;
        gate.stormEvents = [];
        return { deliver: true, reason: "storm-declared", coalesced: [] };
    }

    // --- Per-topic rate limit with coalescing ------------------------------
    let window = gate.windows.get(topic);
    if (!window || now - window.windowStart >= gate.cfg.rateLimitWindowMs) {
        window = { windowStart: now, count: 0, pending: [] };
        gate.windows.set(topic, window);
    }
    window.count += 1;

    if (window.count > gate.cfg.rateLimitMax) {
        window.pending.push(eventData);
        return { deliver: false, reason: "rate-limited", coalesced: [] };
    }

    return { deliver: true, reason: "ok", coalesced: [] };
}

/**
 * Collect coalesced summaries that are due: topics whose rate-limit window
 * has closed with pending excess. Returns array of
 * { topic, count, events } and clears the pending lists.
 */
function drainCoalesced(gate, now) {
    const due = [];
    for (const [topic, window] of gate.windows) {
        if (window.pending.length > 0 && now - window.windowStart >= gate.cfg.rateLimitWindowMs) {
            due.push({ topic, count: window.pending.length, events: window.pending });
            window.pending = [];
            window.count = 0;
            window.windowStart = now;
        }
    }
    return due;
}

// ---------------------------------------------------------------------------
// Notification plan building
// ---------------------------------------------------------------------------

/**
 * Build a notification plan for an alarm event + escalation context.
 * Plans are mode-agnostic: Apprise mode POSTs them, Direct mode emits them
 * on msg.notify.
 *
 * @param {Object} eventData   - the alarm event (msg.alarm payload)
 * @param {Object} record      - the alarm record (ack/silence state)
 * @param {Array}  targets     - resolved Apprise target URLs for recipients
 * @param {Object} escalation  - { level, tier, repeat } or null
 * @param {Object} prefs       - resolved rule { minPriority, ... }
 * @returns {Object|null} plan or null when suppressed (silenced/quiet)
 */
function buildNotificationPlan(eventData, record, targets, escalation, prefs, now) {
    if (!eventData) {
        return null;
    }
    // Silenced alarms never notify (state still tracked, GUI still shows).
    if (record && record.silencedUntil !== null && record.silencedUntil > now) {
        return null;
    }
    // Priority floor from prefs.
    if (prefs && priorityRank(eventData.priority) < priorityRank(prefs.minPriority)) {
        return null;
    }
    if (!targets || targets.length === 0) {
        return null;
    }

    const isEscalation = escalation && escalation.level > 0;
    const title = isEscalation
        ? `ESCALATION L${escalation.level}: ${eventData.title || eventData.topic || "Alarm"}`
        : (eventData.title || eventData.topic || "Alarm");

    return {
        alarmKey: alarmKey(eventData),
        title,
        message: eventData.message || "",
        priority: eventData.priority || "normal",
        topic: eventData.topic || "",
        escalationLevel: isEscalation ? escalation.level : 0,
        escalationTier: isEscalation ? escalation.tier : null,
        isRepeat: !!(escalation && escalation.repeat),
        acknowledged: !!(record && record.acknowledged),
        value: eventData.value !== undefined ? eventData.value : null,
        units: eventData.units || "",
        timestamp: eventData.timestamp || new Date(now).toISOString(),
        targets
    };
}

/**
 * Resolve which roster members should receive a notification for an event
 * at a given escalation tier. Applies quiet hours (unless the priority is
 * in the member's exceptPriorities list, or the resolved rule sets
 * bypassQuietHours).
 *
 * @param {Array}  roster
 * @param {Object} eventData
 * @param {number} tier
 * @param {Object} [rule] - resolved rule; when rule.bypassQuietHours is
 *   true, quiet hours are ignored for this notification.
 * @param {number} [now] - current time (ms). Defaults to Date.now() so
 *   existing callers keep working; nodes pass utils.clock.now() so the
 *   whole alarm path stays on the (simulated-time testable) clock.
 */
function resolveTargets(roster, eventData, tier, rule, now) {
    const wantedTier = tier || 1;
    const priority = (eventData && eventData.priority) || "normal";
    const bypass = !!(rule && rule.bypassQuietHours);
    const when = now === undefined ? Date.now() : now;
    const targets = [];
    for (const member of roster) {
        if (member.tier !== wantedTier) {
            continue;
        }
        if (!bypass && member.quietHours && inQuietHours(member.quietHours, when) &&
                !member.quietHours.exceptPriorities.includes(priority)) {
            continue;
        }
        targets.push(...member.targets);
    }
    // De-duplicate while preserving order.
    return [...new Set(targets)];
}

/**
 * Resolve the initial-notification targets for a fresh trigger: tier 1 as
 * usual, PLUS the rule's escalateTier when set ("escalate to tier N
 * immediately" — tier 1 still gets the normal notification, tier N is
 * added, and the escalation ladder continues normally from there).
 */
function resolveInitialTargets(roster, eventData, rule, now) {
    const base = resolveTargets(roster, eventData, 1, rule, now);
    const escTier = rule && rule.escalateTier;
    if (!escTier || escTier === 1) {
        return base;
    }
    const extra = resolveTargets(roster, eventData, escTier, rule, now);
    return [...new Set(base.concat(extra))];
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
    PRIORITIES,
    DEFAULT_ESCALATION,
    DEFAULT_GATE,

    alarmKey,
    createRecord,
    applyEvent,
    acknowledge,
    silence,
    unsilence,
    expireSilences,
    pruneRecords,

    escalationLevelFor,
    dueEscalationSteps,

    normalizeRoster,
    normalizeQuietHours,
    inQuietHours,
    normalizeRule,
    normalizeTier,
    normalizeLadder,
    normalizeEscalation,
    normalizePrefs,
    resolvePrefs,
    priorityRank,

    createGateState,
    normalizeGateConfig,
    gateCheck,
    drainCoalesced,

    buildNotificationPlan,
    resolveTargets,
    resolveInitialTargets,

    // exposed for tests
    _cloneJson: cloneJson
};