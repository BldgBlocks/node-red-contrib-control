/**
 * Tests for ramp-block: linear ramp generator with configurable start/target/rate.
 */
const assert = require("assert");
const { helper, buildFlow, waitForMessage, sendTagged, wait } = require("./test-helpers");

const rampBlock = require("../nodes/ramp-block");

describe("ramp-block", function() {
    this.timeout(5000);

    afterEach(function() {
        return helper.unload();
    });

    /**
     * Attach a status spy to a node. The Node-RED test helper's node.status()
     * getter crashes in this environment, so we replace it with a spy.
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

    it("should ramp from start to target on input", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const out = helper.getNode("out");

                // Send input to start ramping
                node.receive({ payload: 50, topic: "ramp-test" });

                // Wait for first output (should be near 0, then ramp up)
                waitForMessage(out, 200).then(msg => {
                    try {
                        assert.ok(msg.payload >= 0 && msg.payload <= 10, `expected payload near 0, got ${msg.payload}`);
                        assert.strictEqual(msg.topic, "ramp-test", "topic should be preserved");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should update target via context", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                sendTagged(node, "target", 75);
                wait(10).then(() => {
                    try {
                        assert.ok(status.text.includes("75"), `expected status to include 75, got: ${status.text}`);
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should update rate via context", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                sendTagged(node, "rate", 5);
                wait(10).then(() => {
                    try {
                        assert.ok(status.text.includes("5.00/s"), `expected status to include 5.00/s, got: ${status.text}`);
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should reset to startValue via context", function() {
        const flow = buildFlow("ramp-block", { startValue: 10, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                // Start ramping
                node.receive({ payload: 50 });
                wait(50).then(() => {
                    // Reset
                    sendTagged(node, "reset", true);
                    return wait(10);
                }).then(() => {
                    try {
                        assert.ok(status.text.includes("reset"), `expected reset status, got: ${status.text}`);
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should reject invalid target via context", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                sendTagged(node, "target", "not-a-number");
                wait(10).then(() => {
                    try {
                        assert.strictEqual(status.fill, "red");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should reject invalid rate via context", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                sendTagged(node, "rate", -5);
                wait(10).then(() => {
                    try {
                        assert.strictEqual(status.fill, "red");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should warn on unknown context", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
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
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                node.receive({ context: "target" });
                wait(10).then(() => {
                    try {
                        assert.strictEqual(status.fill, "red");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should error on invalid input payload", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const status = trackStatus(node);

                node.receive({ payload: "not-a-number" });
                wait(10).then(() => {
                    try {
                        assert.strictEqual(status.fill, "red");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should ramp downward when target is below current", function() {
        const flow = buildFlow("ramp-block", { startValue: 100, targetValue: 0, rate: 20 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const out = helper.getNode("out");

                // Input sets target to 0, should ramp down from 100
                node.receive({ payload: 0 });

                waitForMessage(out, 200).then(msg => {
                    try {
                        assert.ok(msg.payload < 100, `expected payload to decrease from 100, got ${msg.payload}`);
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });

    it("should preserve message properties during ramp", function() {
        const flow = buildFlow("ramp-block", { startValue: 0, targetValue: 100, rate: 10 });
        return new Promise((resolve, reject) => {
            helper.load(rampBlock, flow, function() {
                const node = helper.getNode("n1");
                const out = helper.getNode("out");

                node.receive({ payload: 50, topic: "preserve-me", custom: "value" });

                waitForMessage(out, 200).then(msg => {
                    try {
                        assert.strictEqual(msg.topic, "preserve-me");
                        assert.strictEqual(msg.custom, "value");
                        resolve();
                    } catch (err) { reject(err); }
                }).catch(reject);
            });
        });
    });
});