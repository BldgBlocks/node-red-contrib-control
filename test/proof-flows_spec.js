/**
 * Proof flow verification tests.
 *
 * These tests load the ACTUAL proof flow JSON files from examples/proofs/
 * through the proof-loader shim (debug -> helper, inject -> dropped) and
 * verify that nodes behave as expected in a live fake runtime. This means
 * the proof artifacts themselves are regression-tested: if someone edits a
 * proof flow and breaks its wiring, these tests fail.
 */
const assert = require("assert");
const { helper, waitForMessage, wait } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");

const sineWave = require("../nodes/sine-wave-block");
const triangleWave = require("../nodes/triangle-wave-block");
const sawToothWave = require("../nodes/saw-tooth-wave-block");
const rampBlock = require("../nodes/ramp-block");

describe("proof flows", function() {
    this.timeout(5000);

    afterEach(function() {
        return helper.unload();
    });

    describe("wave-blocks.json", function() {
        let flowData;

        before(function() {
            flowData = loadProofFlow("wave-blocks.json");
        });

        it("should generate sine wave output within limits", function() {
            return new Promise((resolve, reject) => {
                const flow = shimFlow(flowData, ["sine-wave-block"]);
                helper.load(sineWave, flow, function() {
                    const sineNode = helper.getNode("sine-wave-node");
                    const outNode = helper.getNode("sine-debug-node");

                    waitForMessage(outNode).then(msg => {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 100,
                                `sine output ${msg.payload} outside [0, 100]`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);

                    sineNode.receive({ payload: 0 });
                });
            });
        });

        it("should generate triangle wave output within limits", function() {
            return new Promise((resolve, reject) => {
                const flow = shimFlow(flowData, ["triangle-wave-block"]);
                helper.load(triangleWave, flow, function() {
                    const triangleNode = helper.getNode("triangle-wave-node");
                    const outNode = helper.getNode("triangle-debug-node");

                    waitForMessage(outNode).then(msg => {
                        try {
                            assert.ok(msg.payload >= 10 && msg.payload <= 50,
                                `triangle output ${msg.payload} outside [10, 50]`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);

                    triangleNode.receive({ payload: 0 });
                });
            });
        });

        it("should generate sawtooth wave output within limits", function() {
            return new Promise((resolve, reject) => {
                const flow = shimFlow(flowData, ["saw-tooth-wave-block"]);
                helper.load(sawToothWave, flow, function() {
                    const sawNode = helper.getNode("sawtooth-wave-node");
                    const outNode = helper.getNode("sawtooth-debug-node");

                    waitForMessage(outNode).then(msg => {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 10,
                                `sawtooth output ${msg.payload} outside [0, 10]`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);

                    sawNode.receive({ payload: 0 });
                });
            });
        });
    });

    describe("ramp-block.json", function() {
        let flowData;

        before(function() {
            flowData = loadProofFlow("ramp-block.json");
        });

        it("should ramp from start to target", function() {
            return new Promise((resolve, reject) => {
                const flow = shimFlow(flowData, ["ramp-block"]);
                helper.load(rampBlock, flow, function() {
                    const rampNode = helper.getNode("ramp-node");
                    const outNode = helper.getNode("ramp-debug-node");

                    waitForMessage(outNode).then(msg => {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 10,
                                `ramp output ${msg.payload} should be near start value`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);

                    rampNode.receive({ payload: 100 });
                });
            });
        });

        it("should update target via context", function() {
            return new Promise((resolve, reject) => {
                const flow = shimFlow(flowData, ["ramp-block"]);
                helper.load(rampBlock, flow, function() {
                    const rampNode = helper.getNode("ramp-node");

                    // Status spy — node.status() getter crashes in the helper
                    const last = { fill: null, text: "" };
                    rampNode.status = function(s) {
                        if (typeof s === "string" || typeof s === "number") {
                            last.text = String(s);
                        } else {
                            last.fill = s.fill;
                            last.text = s.text;
                        }
                    };

                    rampNode.receive({ context: "target", payload: 50 });

                    wait(50).then(() => {
                        try {
                            assert.ok(last.text.includes("50"),
                                `expected status to include 50, got: ${last.text}`);
                            resolve();
                        } catch (err) { reject(err); }
                    }).catch(reject);
                });
            });
        });
    });
});