// =========================================================================
// alarm-core unit tests — pure logic, no Node-RED.
// =========================================================================
const assert = require("assert");
const core = require("../lib/alarm-core");

function event(overrides) {
    return Object.assign({
        nodeId: "n1",
        nodeName: "test-collector",
        topic: "Alarms_Test",
        priority: "high",
        title: "Test Alarm",
        message: "condition active",
        state: true,
        value: 55,
        timestamp: new Date(1000000).toISOString(),
        transition: "false → true"
    }, overrides || {});
}

describe("alarm-core", function() {

    describe("alarmKey", function() {
        it("derives topic:nodeId, falls back to topic then 'alarm'", function() {
            assert.strictEqual(core.alarmKey(event()), "Alarms_Test:n1");
            assert.strictEqual(core.alarmKey({ topic: "T" }), "T");
            assert.strictEqual(core.alarmKey({}), "alarm");
        });
    });

    describe("ack/silence state machine", function() {
        it("tracks trigger → ack → clear lifecycle", function() {
            const records = new Map();
            let res = core.applyEvent(records, event(), 1000);
            assert.strictEqual(res.transition, "triggered");
            assert.strictEqual(res.record.acknowledged, false);

            // Duplicate active event: no transition, state preserved.
            res = core.applyEvent(records, event({ value: 60 }), 2000);
            assert.strictEqual(res.transition, null);

            assert.strictEqual(core.acknowledge(records, "Alarms_Test:n1", "franklin", 3000), true);
            const record = records.get("Alarms_Test:n1");
            assert.strictEqual(record.acknowledged, true);
            assert.strictEqual(record.ackBy, "franklin");
            assert.strictEqual(record.ackAt, 3000);

            // Second ack is a no-op.
            assert.strictEqual(core.acknowledge(records, "Alarms_Test:n1", "other", 4000), false);
            assert.strictEqual(record.ackBy, "franklin");

            res = core.applyEvent(records, event({ state: false, transition: "true → false" }), 5000);
            assert.strictEqual(res.transition, "cleared");
            assert.strictEqual(record.state, false);
            assert.strictEqual(record.clearedAt, 5000);
        });

        it("fresh trigger never re-attaches a stale persisted ack", function() {
            const records = new Map();
            const persisted = new Map([["Alarms_Test:n1", { acknowledged: true, ackBy: "franklin", ackAt: 500 }]]);
            const res = core.applyEvent(records, event(), 1000, persisted);
            assert.strictEqual(res.transition, "triggered");
            assert.strictEqual(res.record.acknowledged, false);
            assert.strictEqual(res.record.ackBy, null);
            // A second fresh episode after a clear also starts unacked.
            core.applyEvent(records, event({ state: false }), 2000);
            const res2 = core.applyEvent(records, event(), 3000, persisted);
            assert.strictEqual(res2.transition, "triggered");
            assert.strictEqual(res2.record.acknowledged, false);
        });

        it("acks unknown keys and already-cleared alarms are no-ops", function() {
            const records = new Map();
            assert.strictEqual(core.acknowledge(records, "nope", "u", 1000), false);
            core.applyEvent(records, event(), 1000);
            core.applyEvent(records, event({ state: false }), 2000);
            assert.strictEqual(core.acknowledge(records, "Alarms_Test:n1", "u", 3000), false);
        });

        it("silence sets and expires; unsilence clears", function() {
            const records = new Map();
            core.applyEvent(records, event(), 1000);
            const until = core.silence(records, "Alarms_Test:n1", 30, 1000);
            assert.strictEqual(until, 1000 + 30 * 60 * 1000);

            assert.deepStrictEqual(core.expireSilences(records, until - 1), []);
            assert.deepStrictEqual(core.expireSilences(records, until), ["Alarms_Test:n1"]);
            assert.strictEqual(records.get("Alarms_Test:n1").silencedUntil, null);

            core.silence(records, "Alarms_Test:n1", 10, 2000);
            assert.strictEqual(core.unsilence(records, "Alarms_Test:n1"), true);
            assert.strictEqual(core.unsilence(records, "Alarms_Test:n1"), false);
            assert.strictEqual(core.silence(records, "unknown", 10, 2000), null);
        });

        it("prunes cleared records older than max age", function() {
            const records = new Map();
            core.applyEvent(records, event(), 1000);
            core.applyEvent(records, event({ state: false }), 2000);
            const hour = 60 * 60 * 1000;
            assert.deepStrictEqual(core.pruneRecords(records, 2000 + hour - 1), []);
            assert.deepStrictEqual(core.pruneRecords(records, 2000 + hour + 1), ["Alarms_Test:n1"]);
            assert.strictEqual(records.size, 0);
        });
    });

    describe("escalation ladder", function() {
        it("computes level from age against the priority policy", function() {
            const records = new Map();
            core.applyEvent(records, event({ priority: "urgent" }), 0);
            const record = records.get("Alarms_Test:n1");
            const policy = core.DEFAULT_ESCALATION;

            assert.strictEqual(core.escalationLevelFor(record, 0, policy), 1);
            assert.strictEqual(core.escalationLevelFor(record, 29 * 60 * 1000, policy), 1);
            assert.strictEqual(core.escalationLevelFor(record, 30 * 60 * 1000, policy), 2);
            assert.strictEqual(core.escalationLevelFor(record, 60 * 60 * 1000, policy), 3);
        });

        it("acked alarms and low priority never escalate", function() {
            const records = new Map();
            core.applyEvent(records, event({ priority: "urgent" }), 0);
            const record = records.get("Alarms_Test:n1");
            core.acknowledge(records, "Alarms_Test:n1", "u", 1000);
            assert.strictEqual(core.escalationLevelFor(record, 99 * 60 * 1000, core.DEFAULT_ESCALATION), null);

            core.applyEvent(records, event({ nodeId: "n2", priority: "low" }), 0);
            assert.strictEqual(core.escalationLevelFor(records.get("Alarms_Test:n2"), 99 * 60 * 1000, core.DEFAULT_ESCALATION), null);
        });

        it("dueEscalationSteps fires each step once, then repeats on schedule", function() {
            const records = new Map();
            core.applyEvent(records, event({ priority: "urgent" }), 0);
            const record = records.get("Alarms_Test:n1");
            const policy = core.DEFAULT_ESCALATION;
            const fired = new Map();

            // t=0: step 0 due (afterMs 0).
            let due = core.dueEscalationSteps(record, 0, policy, fired);
            assert.deepStrictEqual(due, [{ tier: 1, stepIndex: 0, repeat: false }]);
            fired.set(0, 0);

            // t=1min: step 0 already fired, repeat is 15min → nothing.
            assert.deepStrictEqual(core.dueEscalationSteps(record, 60 * 1000, policy, fired), []);

            // t=15min: step 0 repeat due (step 1 not yet — afterMs is 30min).
            due = core.dueEscalationSteps(record, 15 * 60 * 1000, policy, fired);
            assert.deepStrictEqual(due, [{ tier: 1, stepIndex: 0, repeat: true }]);
            fired.set(0, 15 * 60 * 1000);

            // t=30min: step 1 (tier 2) fires; step 0's 15min repeat is also due.
            due = core.dueEscalationSteps(record, 30 * 60 * 1000, policy, fired);
            assert.deepStrictEqual(due, [
                { tier: 1, stepIndex: 0, repeat: true },
                { tier: 2, stepIndex: 1, repeat: false }
            ]);
        });
    });

    describe("roster + prefs normalization", function() {
        it("normalizes roster: drops invalid, clamps tier, dedupes ids", function() {
            const roster = core.normalizeRoster([
                { id: "a", name: "Alice", tier: 1, targets: ["json://a@host", ""] },
                { id: "a", name: "Dup" },
                { id: "b", tier: 9, targets: "not-an-array" },
                null,
                { name: "no id" }
            ]);
            assert.strictEqual(roster.length, 2);
            assert.deepStrictEqual(roster[0], {
                id: "a", name: "Alice", tier: 1,
                targets: ["json://a@host"], quietHours: null
            });
            assert.strictEqual(roster[1].tier, 3);
            assert.deepStrictEqual(roster[1].targets, []);
        });

        it("normalizes quiet hours incl. midnight wrap", function() {
            const qh = core.normalizeQuietHours({ start: "22:00", end: "06:00", exceptPriorities: ["urgent", "bogus"] });
            assert.deepStrictEqual(qh.exceptPriorities, ["urgent"]);
            assert.strictEqual(core.inQuietHours(qh, new Date("2026-01-01T23:00:00")), true);
            assert.strictEqual(core.inQuietHours(qh, new Date("2026-01-01T05:00:00")), true);
            assert.strictEqual(core.inQuietHours(qh, new Date("2026-01-01T12:00:00")), false);
            assert.strictEqual(core.normalizeQuietHours({ start: "bogus" }), null);
        });

        it("normalizes prefs (rule lists, legacy single rules) and resolves most-specific match", function() {
            const prefs = core.normalizePrefs({
                Alarms_HVAC: [
                    { name: "quiet hours", minPriority: "low" },
                    { name: "critical", minPriority: "urgent", escalateTier: 2, bypassQuietHours: true }
                ],
                // Legacy single-rule shape is wrapped into a list.
                Alarms_Vent: { minPriority: "high" },
                "*": { minPriority: "low" },
                bad: "not-an-object"
            });
            assert.strictEqual(prefs.Alarms_HVAC.length, 2);
            assert.deepStrictEqual(prefs.Alarms_HVAC[1], {
                name: "critical", match: "", minPriority: "urgent", escalateTier: 2,
                bypassQuietHours: true, ladder: null
            });
            assert.deepStrictEqual(prefs.Alarms_Vent, [
                { name: "rule 1", match: "", minPriority: "high", escalateTier: null, bypassQuietHours: false, ladder: null }
            ]);
            assert.strictEqual(prefs.bad, undefined);

            // Low alarm matches the lowest-floor rule; urgent matches the
            // highest-floor rule it meets.
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "low" }).name,
                "quiet hours"
            );
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "urgent" }).name,
                "critical"
            );
            // Normal priority meets the low floor but not the urgent one.
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "normal" }).name,
                "quiet hours"
            );
            // Wildcard fallback for topics without rules.
            assert.deepStrictEqual(
                core.resolvePrefs(prefs, { topic: "Other", priority: "low" }),
                { name: "rule 1", match: "", minPriority: "low", escalateTier: null, bypassQuietHours: false, ladder: null }
            );
        });

        it("matches rules by keyword in the alarm title", function() {
            const prefs = core.normalizePrefs({
                Alarms_HVAC: [
                    { name: "supply air", match: "supply air", minPriority: "low", escalateTier: 2 },
                    { name: "filter", match: "filter", minPriority: "low" },
                    { name: "any hvac", minPriority: "low" }
                ]
            });
            // Title contains "supply air" → the supply-air rule wins (has
            // escalateTier; the generic "any hvac" also matches but ties keep
            // first-declared, and supply-air is declared first).
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "high", title: "Supply Air Temp High" }).name,
                "supply air"
            );
            // Title contains "filter" → the filter rule (no escalateTier).
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "low", title: "Filter Replacement Due" }).name,
                "filter"
            );
            // Title matches no keyword → falls to the generic rule.
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "normal", title: "Return Air Sensor" }).name,
                "any hvac"
            );
            // Keyword matching is case-insensitive.
            assert.strictEqual(
                core.resolvePrefs(prefs, { topic: "Alarms_HVAC", priority: "high", title: "SUPPLY AIR HIGH" }).name,
                "supply air"
            );
            // A keyword rule does NOT match an alarm whose title lacks it,
            // even at a higher priority floor.
            const kwOnly = core.normalizePrefs({
                T: [{ name: "urgent-only", match: "critical", minPriority: "urgent" }]
            });
            assert.strictEqual(
                core.resolvePrefs(kwOnly, { topic: "T", priority: "urgent", title: "Something Else" }).name,
                "default"
            );
        });

        it("normalizes rule overrides (escalateTier, bypassQuietHours, ladder)", function() {
            // Full-power rule.
            const rule = core.normalizeRule({
                name: "escalate fast",
                minPriority: "high",
                escalateTier: 3,
                bypassQuietHours: true,
                ladder: [
                    { tier: 1, afterMs: 0, repeatMs: 600000 },
                    { tier: 3, afterMs: 900000, repeatMs: 900000 }
                ]
            }, 0);
            assert.deepStrictEqual(rule, {
                name: "escalate fast", match: "", minPriority: "high", escalateTier: 3,
                bypassQuietHours: true,
                ladder: [
                    { tier: 1, afterMs: 0, repeatMs: 600000 },
                    { tier: 3, afterMs: 900000, repeatMs: 900000 }
                ]
            });

            // Floor-only rule gets safe defaults for the rest.
            const bare = core.normalizeRule({ minPriority: "urgent" }, 1);
            assert.deepStrictEqual(bare, {
                name: "rule 2", match: "", minPriority: "urgent", escalateTier: null,
                bypassQuietHours: false, ladder: null
            });

            // Invalid values fall back: bad tier → null, bad priority → low,
            // non-boolean bypass → false, empty/invalid ladder → null.
            const bad = core.normalizeRule({
                minPriority: "bogus", escalateTier: 9, bypassQuietHours: "yes",
                ladder: []
            }, 0);
            assert.deepStrictEqual(bad, {
                name: "rule 1", match: "", minPriority: "low", escalateTier: null,
                bypassQuietHours: false, ladder: null
            });

            // Keyword is trimmed; non-string match falls back to "".
            assert.strictEqual(core.normalizeRule({ match: "  supply air  " }, 0).match, "supply air");
            assert.strictEqual(core.normalizeRule({ match: 42 }, 0).match, "");

            // Ladder steps with invalid tiers are dropped; negatives clamp to 0.
            const ladder = core.normalizeLadder([
                { tier: 2, afterMs: -5, repeatMs: -5 },
                { tier: 99, afterMs: 0, repeatMs: 0 },
                null
            ]);
            assert.deepStrictEqual(ladder, [{ tier: 2, afterMs: 0, repeatMs: 0 }]);
        });

        it("normalizeEscalation sanitizes a persisted policy", function() {
            // Unknown priority keys are dropped; known keys are normalized.
            const out = core.normalizeEscalation({
                urgent: [
                    { tier: 1, afterMs: 0, repeatMs: 60000 },
                    { tier: 9, afterMs: 30000 }   // invalid tier → dropped
                ],
                bogus: [{ tier: 1, afterMs: 0 }], // unknown priority → dropped
                low: "not-an-array"               // invalid ladder → dropped
            });
            assert.deepStrictEqual(out, {
                urgent: [{ tier: 1, afterMs: 0, repeatMs: 60000 }]
            });
            // Non-object input → empty object.
            assert.deepStrictEqual(core.normalizeEscalation(null), {});
            assert.deepStrictEqual(core.normalizeEscalation("x"), {});
        });

        it("resolveTargets honors bypassQuietHours from the resolved rule", function() {
            const roster = core.normalizeRoster([
                { id: "a", tier: 1, targets: ["t1://a"] },
                { id: "c", tier: 1, targets: ["t1://c"], quietHours: { start: "00:00", end: "23:59", exceptPriorities: [] } }
            ]);
            const event = { priority: "normal" };
            // Without bypass: c is quiet (window covers everything) → skipped.
            assert.deepStrictEqual(core.resolveTargets(roster, event, 1), ["t1://a"]);
            // With bypassQuietHours: c is included.
            assert.deepStrictEqual(
                core.resolveTargets(roster, event, 1, { bypassQuietHours: true }).sort(),
                ["t1://a", "t1://c"]
            );
        });

        it("resolveInitialTargets adds escalateTier on top of tier 1", function() {
            const roster = core.normalizeRoster([
                { id: "a", tier: 1, targets: ["t1://a"] },
                { id: "b", tier: 2, targets: ["t2://b"] },
                { id: "c", tier: 3, targets: ["t3://c"] }
            ]);
            const event = { priority: "normal" };
            // No escalateTier → tier 1 only.
            assert.deepStrictEqual(core.resolveInitialTargets(roster, event, null), ["t1://a"]);
            assert.deepStrictEqual(core.resolveInitialTargets(roster, event, { escalateTier: null }), ["t1://a"]);
            // escalateTier 1 → still tier 1 only (no duplicate).
            assert.deepStrictEqual(core.resolveInitialTargets(roster, event, { escalateTier: 1 }), ["t1://a"]);
            // escalateTier 2 → tier 1 AND tier 2 (tier 1 not skipped).
            assert.deepStrictEqual(
                core.resolveInitialTargets(roster, event, { escalateTier: 2 }).sort(),
                ["t1://a", "t2://b"]
            );
            // escalateTier 3 → tier 1 AND tier 3.
            assert.deepStrictEqual(
                core.resolveInitialTargets(roster, event, { escalateTier: 3 }).sort(),
                ["t1://a", "t3://c"]
            );
        });

        it("dueEscalationSteps uses a rule's custom ladder when present", function() {
            const records = new Map();
            core.applyEvent(records, event({ priority: "low" }), 0);
            const record = records.get("Alarms_Test:n1");
            const fired = new Map();
            // Default policy: low → no steps. Custom ladder overrides that.
            const rule = { ladder: [{ tier: 2, afterMs: 10 * 60 * 1000, repeatMs: 0 }] };
            assert.deepStrictEqual(core.dueEscalationSteps(record, 0, core.DEFAULT_ESCALATION, fired), []);
            assert.deepStrictEqual(
                core.dueEscalationSteps(record, 10 * 60 * 1000, core.DEFAULT_ESCALATION, fired, rule),
                [{ tier: 2, stepIndex: 0, repeat: false }]
            );
            // No rule → default policy still applies (low → nothing).
            assert.deepStrictEqual(core.dueEscalationSteps(record, 99 * 60 * 1000, core.DEFAULT_ESCALATION, fired), []);
        });
    });

    describe("anti-spam gate", function() {
        it("passes normal notifications, rate-limits excess, coalesces on window close", function() {
            const gate = core.createGateState(core.normalizeGateConfig({
                rateLimitMax: 3, rateLimitWindowMs: 60000, stormCount: 100, stormWindowMs: 60000
            }));
            for (let i = 0; i < 3; i++) {
                const res = core.gateCheck(gate, event({ nodeId: `n${i}` }), 1000);
                assert.strictEqual(res.deliver, true, `send ${i}`);
            }
            const limited = core.gateCheck(gate, event({ nodeId: "n3" }), 2000);
            assert.strictEqual(limited.deliver, false);
            assert.strictEqual(limited.reason, "rate-limited");

            // Window closed with pending excess → coalesced summary.
            const due = core.drainCoalesced(gate, 61000 + 1000);
            assert.strictEqual(due.length, 1);
            assert.strictEqual(due[0].count, 1);
            assert.strictEqual(due[0].topic, "Alarms_Test");
            // Drained: next send in a fresh window passes.
            assert.strictEqual(core.gateCheck(gate, event({ nodeId: "n9" }), 62000).deliver, true);
        });

        it("declares a storm and suppresses until the hold passes", function() {
            const gate = core.createGateState(core.normalizeGateConfig({
                rateLimitMax: 100, rateLimitWindowMs: 60000, stormCount: 5, stormWindowMs: 10000
            }));
            for (let i = 0; i < 4; i++) {
                assert.strictEqual(core.gateCheck(gate, event({ nodeId: `n${i}` }), 1000).deliver, true);
            }
            const fifth = core.gateCheck(gate, event({ nodeId: "n4" }), 2000);
            assert.strictEqual(fifth.reason, "storm-declared");
            assert.strictEqual(fifth.deliver, true);

            // Suppressed within the hold (5× storm window).
            const suppressed = core.gateCheck(gate, event({ nodeId: "n5" }), 3000);
            assert.strictEqual(suppressed.deliver, false);
            assert.strictEqual(suppressed.reason, "storm-suppressed");

            // Hold expired: gate resets and works again.
            const later = core.gateCheck(gate, event({ nodeId: "n6" }), 2000 + 5 * 10000 + 1);
            assert.strictEqual(later.deliver, true);
        });
    });

    describe("notification plans", function() {
        it("builds a plan, respects silence and priority floor", function() {
            const records = new Map();
            core.applyEvent(records, event(), 1000);
            const record = records.get("Alarms_Test:n1");
            const targets = ["json://a@host"];
            const prefs = { minPriority: "low" };

            const plan = core.buildNotificationPlan(event(), record, targets, null, prefs, 1000);
            assert.strictEqual(plan.alarmKey, "Alarms_Test:n1");
            assert.strictEqual(plan.title, "Test Alarm");
            assert.deepStrictEqual(plan.targets, targets);
            assert.strictEqual(plan.escalationLevel, 0);

            // Escalation plan gets a titled prefix.
            const escPlan = core.buildNotificationPlan(
                event(), record, targets, { level: 2, tier: 2, repeat: false }, prefs, 1000
            );
            assert.ok(escPlan.title.startsWith("ESCALATION L2"));
            assert.strictEqual(escPlan.escalationTier, 2);

            // Silenced → no plan.
            core.silence(records, "Alarms_Test:n1", 30, 1000);
            assert.strictEqual(core.buildNotificationPlan(event(), record, targets, null, prefs, 2000), null);

            // Priority below floor → no plan.
            core.unsilence(records, "Alarms_Test:n1");
            const highFloor = { minPriority: "urgent" };
            assert.strictEqual(core.buildNotificationPlan(event({ priority: "normal" }), record, targets, null, highFloor, 2000), null);

            // No targets → no plan.
            assert.strictEqual(core.buildNotificationPlan(event(), record, [], null, prefs, 2000), null);
        });

        it("resolveTargets picks tier members, skips quiet-hours (unless excepted)", function() {
            const roster = core.normalizeRoster([
                { id: "a", tier: 1, targets: ["t1://a"] },
                { id: "b", tier: 2, targets: ["t2://b"] },
                { id: "c", tier: 1, targets: ["t1://c"], quietHours: { start: "00:00", end: "23:59", exceptPriorities: ["urgent"] } }
            ]);
            // Normal priority: c is quiet (window covers everything) → skipped.
            assert.deepStrictEqual(
                core.resolveTargets(roster, { priority: "normal" }, 1),
                ["t1://a"]
            );
            // Urgent: c excepted → included.
            assert.deepStrictEqual(
                core.resolveTargets(roster, { priority: "urgent" }, 1).sort(),
                ["t1://a", "t1://c"]
            );
            // Tier 2 only.
            assert.deepStrictEqual(
                core.resolveTargets(roster, { priority: "normal" }, 2),
                ["t2://b"]
            );
        });

        it("resolveTargets evaluates quiet hours against the explicit now", function() {
            // 22:00–06:00 quiet window; "c" is quiet inside it.
            const roster = core.normalizeRoster([
                { id: "a", tier: 1, targets: ["t1://a"] },
                { id: "c", tier: 1, targets: ["t1://c"], quietHours: { start: "22:00", end: "06:00", exceptPriorities: [] } }
            ]);
            // 23:00 local → inside quiet hours → c skipped.
            const night = new Date(2026, 0, 1, 23, 0, 0);
            assert.deepStrictEqual(
                core.resolveTargets(roster, { priority: "normal" }, 1, null, night.getTime()),
                ["t1://a"]
            );
            // 12:00 local → outside → c included.
            const day = new Date(2026, 0, 1, 12, 0, 0);
            assert.deepStrictEqual(
                core.resolveTargets(roster, { priority: "normal" }, 1, null, day.getTime()).sort(),
                ["t1://a", "t1://c"]
            );
            // resolveInitialTargets threads now through as well.
            assert.deepStrictEqual(
                core.resolveInitialTargets(roster, { priority: "normal" }, null, night.getTime()),
                ["t1://a"]
            );
        });
    });
});