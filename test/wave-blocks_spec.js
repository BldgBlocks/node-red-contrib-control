/**
 * Shared behavior tests for the wave block family (sine, triangle, sawtooth).
 * All three share the phase engine in utils.js, so they are tested together
 * with per-shape value assertions.
 */
const assert = require("assert");
const { helper, buildFlow, waitForMessage, sendTagged, wait } = require("./test-helpers");

const sineWave = require("../nodes/sine-wave-block");
const triangleWave = require("../nodes/triangle-wave-block");
const sawToothWave = require("../nodes/saw-tooth-wave-block");

/**
 * Attach a status spy to a node. The Node-RED test helper's node.status()
 * setter crashes in this environment (Flow.handleStatus), so we replace it
 * with a spy that records the last status object.
 */
function trackStatus(node) {
    const last = { fill: null, shape: null, text: "" };
    node.status = function(s) {
        if (typeof s === "string" || typeof s === "number") {
            last.fill = last.fill || "green";
            last.text = String(s);
        } else {
            last.fill = s.fill;
            last.shape = s.shape;
            last.text = s.text;
        }
    };
    return last;
}

const WAVES = [
    { type: "sine-wave-block", register: sineWave },
    { type: "triangle-wave-block", register: triangleWave },
    { type: "saw-tooth-wave-block", register: sawToothWave }
];

describe("wave blocks (shared engine)", function() {
    this.timeout(5000);

    afterEach(function() {
        return helper.unload();
    });

    WAVES.forEach(({ type, register }) => {
        describe(type, function() {
            it("should emit within range on trigger", function() {
                const flow = buildFlow(type, { lowerLimit: 10, upperLimit: 20, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const out = helper.getNode("out");
                        waitForMessage(out).then(msg => {
                            try {
                                assert.ok(msg.payload >= 10 && msg.payload <= 20, `payload ${msg.payload} outside [10, 20]`);
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                        node.receive({ payload: 0 });
                    });
                });
            });

            it("should preserve other message properties", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const out = helper.getNode("out");
                        waitForMessage(out).then(msg => {
                            try {
                                assert.strictEqual(msg.topic, "keep-me");
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                        node.receive({ topic: "keep-me", payload: 0 });
                    });
                });
            });

            it("should update lowerLimit via context", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        sendTagged(node, "lowerLimit", 50);
                        wait(10).then(() => {
                            try {
                                assert.ok(status.text.includes("50"), `unexpected status: ${status.text}`);
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should adjust upperLimit down when lowerLimit exceeds it", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        sendTagged(node, "lowerLimit", 120);
                        wait(10).then(() => {
                            try {
                                assert.ok(status.text.includes("upper adjusted"), `expected upper adjustment, got: ${status.text}`);
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should update period via context with units", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        node.receive({ context: "period", payload: 2, units: "seconds" });
                        wait(10).then(() => {
                            try {
                                assert.ok(status.text.includes("2000"), `expected 2000 ms period, got: ${status.text}`);
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should reject invalid period via context", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        node.receive({ context: "period", payload: -5 });
                        wait(10).then(() => {
                            try {
                                assert.strictEqual(status.fill, "red");
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should reset phase via reset context", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        node.receive({ payload: 0 });
                        wait(50).then(() => {
                            sendTagged(node, "reset", true);
                            return wait(10);
                        }).then(() => {
                            try {
                                assert.ok(status.text.includes("phase reset"), `expected phase reset status, got: ${status.text}`);
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should warn on unknown context", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        node.receive({ context: "bogus", payload: 1 });
                        wait(10).then(() => {
                            try {
                                assert.strictEqual(status.fill, "yellow");
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });

            it("should error on missing payload for context", function() {
                const flow = buildFlow(type, { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
                return new Promise((resolve, reject) => {
                    helper.load(register, flow, function() {
                        const node = helper.getNode("n1");
                        const status = trackStatus(node);
                        node.receive({ context: "lowerLimit" });
                        wait(10).then(() => {
                            try {
                                assert.strictEqual(status.fill, "red");
                                resolve();
                            } catch (err) { reject(err); }
                        }).catch(reject);
                    });
                });
            });
        });
    });

    describe("shape correctness", function() {
        it("sine should start near midrange (phase 0 -> 50)", function() {
            const flow = buildFlow("sine-wave-block", { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
            return new Promise((resolve, reject) => {
                helper.load(sineWave, flow, function() {
                    const node = helper.getNode("n1");
                    waitForMessage(helper.getNode("out")).then(msg => {
                        try {
                            assert.ok(Math.abs(msg.payload - 50) <= 5, `sine at phase 0 should be ~50, got ${msg.payload}`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);
                    node.receive({ payload: 0 });
                });
            });
        });

        it("sawtooth should start at lowerLimit", function() {
            const flow = buildFlow("saw-tooth-wave-block", { lowerLimit: 10, upperLimit: 20, period: 10, periodUnits: "seconds" });
            return new Promise((resolve, reject) => {
                helper.load(sawToothWave, flow, function() {
                    const node = helper.getNode("n1");
                    waitForMessage(helper.getNode("out")).then(msg => {
                        try {
                            assert.ok(msg.payload >= 10 && msg.payload <= 11, `sawtooth at phase 0 should be ~10, got ${msg.payload}`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);
                    node.receive({ payload: 0 });
                });
            });
        });

        it("triangle should start at lowerLimit", function() {
            const flow = buildFlow("triangle-wave-block", { lowerLimit: 0, upperLimit: 100, period: 10, periodUnits: "seconds" });
            return new Promise((resolve, reject) => {
                helper.load(triangleWave, flow, function() {
                    const node = helper.getNode("n1");
                    waitForMessage(helper.getNode("out")).then(msg => {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 10, `triangle at phase 0 should be ~0, got ${msg.payload}`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);
                    node.receive({ payload: 0 });
                });
            });
        });
    });
});