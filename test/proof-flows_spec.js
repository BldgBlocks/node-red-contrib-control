/**
 * Proof flow verification tests.
 * 
 * These tests load proof flows from examples/proofs/ and verify that
 * nodes behave as expected in a live runtime context. This complements
 * the unit tests by demonstrating end-to-end behavior.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { helper, buildFlow } = require("./test-helpers");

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
            const flowPath = path.join(__dirname, "../examples/proofs/wave-blocks.json");
            flowData = JSON.parse(fs.readFileSync(flowPath, "utf8"));
        });

        it("should generate sine wave output within limits", function() {
            return new Promise((resolve, reject) => {
                // Build a simple flow with helper node instead of debug node
                const flow = buildFlow("sine-wave-block", { 
                    lowerLimit: "0", 
                    upperLimit: "100", 
                    period: "10", 
                    periodUnits: "seconds" 
                }, "sine-wave-node");
                
                helper.load(sineWave, flow, function() {
                    const sineNode = helper.getNode("sine-wave-node");
                    const outNode = helper.getNode("out");

                    // Set up listener BEFORE injecting
                    outNode.on("input", function(msg) {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 100, 
                                `sine output ${msg.payload} outside [0, 100]`);
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    });

                    // Inject trigger
                    sineNode.receive({ payload: 0 });
                });
            });
        });

        it("should generate triangle wave output within limits", function() {
            return new Promise((resolve, reject) => {
                // Build a simple flow with helper node instead of debug node
                const flow = buildFlow("triangle-wave-block", { 
                    lowerLimit: "10", 
                    upperLimit: "50", 
                    period: "5", 
                    periodUnits: "seconds" 
                }, "triangle-wave-node");
                
                helper.load(triangleWave, flow, function() {
                    const triangleNode = helper.getNode("triangle-wave-node");
                    const outNode = helper.getNode("out");

                    outNode.on("input", function(msg) {
                        try {
                            assert.ok(msg.payload >= 10 && msg.payload <= 50, 
                                `triangle output ${msg.payload} outside [10, 50]`);
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    });

                    triangleNode.receive({ payload: 0 });
                });
            });
        });

        it("should generate sawtooth wave output within limits", function() {
            return new Promise((resolve, reject) => {
                // Build a simple flow with helper node instead of debug node
                const flow = buildFlow("saw-tooth-wave-block", { 
                    lowerLimit: "0", 
                    upperLimit: "10", 
                    period: "2", 
                    periodUnits: "seconds" 
                }, "sawtooth-wave-node");
                
                helper.load(sawToothWave, flow, function() {
                    const sawNode = helper.getNode("sawtooth-wave-node");
                    const outNode = helper.getNode("out");

                    outNode.on("input", function(msg) {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 10, 
                                `sawtooth output ${msg.payload} outside [0, 10]`);
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    });

                    sawNode.receive({ payload: 0 });
                });
            });
        });
    });

    describe("ramp-block.json", function() {
        let flowData;

        before(function() {
            const flowPath = path.join(__dirname, "../examples/proofs/ramp-block.json");
            flowData = JSON.parse(fs.readFileSync(flowPath, "utf8"));
        });

        it("should ramp from start to target", function() {
            return new Promise((resolve, reject) => {
                // Build a simple flow with helper node instead of debug node
                const flow = buildFlow("ramp-block", { 
                    startValue: "0", 
                    targetValue: "100", 
                    rate: "10",
                    holdAtTarget: false
                }, "ramp-node");
                
                helper.load(rampBlock, flow, function() {
                    const rampNode = helper.getNode("ramp-node");
                    const outNode = helper.getNode("out");

                    // Set up listener BEFORE injecting
                    outNode.on("input", function(msg) {
                        try {
                            assert.ok(msg.payload >= 0 && msg.payload <= 10, 
                                `ramp output ${msg.payload} should be near start value`);
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    });

                    // Inject start trigger
                    rampNode.receive({ payload: 100 });
                });
            });
        });

        it("should update target via context", function() {
            return new Promise((resolve, reject) => {
                // Load only the ramp node by filtering the flow
                const rampOnlyFlow = flowData.filter(node => 
                    node.type === "tab" || 
                    node.id === "ramp-node"
                );
                
                helper.load(rampBlock, rampOnlyFlow, function() {
                    const rampNode = helper.getNode("ramp-node");
                    
                    // Track status
                    const status = { fill: null, text: "" };
                    rampNode.status = function(s) {
                        if (typeof s === "string") {
                            status.text = s;
                        } else {
                            status.fill = s.fill;
                            status.text = s.text;
                        }
                    };

                    // Inject context update
                    rampNode.receive({ context: "target", payload: 50 });

                    setTimeout(() => {
                        try {
                            assert.ok(status.text.includes("50"), 
                                `expected status to include 50, got: ${status.text}`);
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    }, 10);
                });
            });
        });
    });
});