const assert = require("assert");
const { helper, buildFlow, waitForMessage } = require("./test-helpers");
const averageBlock = require("../nodes/average-block");

function averageConfig(overrides = {}) {
    return {
        sampleSize: 3,
        inputProperty: "payload",
        outputProperty: "payload",
        minValid: 0,
        minValidType: "num",
        maxValid: 100,
        maxValidType: "num",
        ...overrides
    };
}

describe("average-block", function() {
    afterEach(() => helper.unload());

    it("computes a rolling average over the window", function(done) {
        helper.load(averageBlock, buildFlow("average-block", averageConfig()), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            let chain = Promise.resolve();
            chain = chain.then(() => {
                const p = waitForMessage(output);
                node.receive({ payload: 10 });
                return p;
            }).then(msg => {
                assert.strictEqual(msg.payload, 10);

                const p2 = waitForMessage(output);
                node.receive({ payload: 20 });
                return p2;
            }).then(msg => {
                assert.strictEqual(msg.payload, 15);

                const p3 = waitForMessage(output);
                node.receive({ payload: 30 });
                return p3;
            }).then(msg => {
                // Window is 3: average of 10, 20, 30
                assert.strictEqual(msg.payload, 20);
                done();
            }).catch(done);
        });
    });

    it("slides the window when sampleSize is exceeded", function(done) {
        helper.load(averageBlock, buildFlow("average-block", averageConfig({ sampleSize: 2 })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            let chain = Promise.resolve();
            chain = chain.then(() => {
                const p = waitForMessage(output);
                node.receive({ payload: 10 });
                return p;
            }).then(() => {
                const p = waitForMessage(output);
                node.receive({ payload: 20 });
                return p;
            }).then(msg => {
                assert.strictEqual(msg.payload, 15);

                const p = waitForMessage(output);
                node.receive({ payload: 30 });
                return p;
            }).then(msg => {
                // Window slid: average of 20, 30
                assert.strictEqual(msg.payload, 25);
                done();
            }).catch(done);
        });
    });

    it("sampleSize context trims the window when shrunk", function(done) {
        helper.load(averageBlock, buildFlow("average-block", averageConfig({ sampleSize: 5 })), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            // Fill the window with 5 values
            let chain = Promise.resolve();
            [10, 20, 30, 40, 50].forEach(v => {
                chain = chain.then(() => {
                    const p = waitForMessage(output);
                    node.receive({ payload: v });
                    return p;
                });
            });

            chain.then(() => {
                assert.strictEqual(node.values.length, 5);

                // Shrink window to 2 — should trim to last 2 values.
                // The input handler is async, so wait for it to process.
                node.receive({ context: "sampleSize", payload: 2 });
                return new Promise(resolve => setTimeout(resolve, 50));
            }).then(() => {
                assert.strictEqual(node.values.length, 2);
                assert.deepStrictEqual(node.values, [40, 50]);

                // Next input should average over the trimmed window
                const p = waitForMessage(output);
                node.receive({ payload: 60 });
                return p;
            }).then(msg => {
                // Average of 50, 60
                assert.strictEqual(msg.payload, 55);
                done();
            }).catch(done);
        });
    });

    it("reset context clears the window", function(done) {
        helper.load(averageBlock, buildFlow("average-block", averageConfig()), function() {
            const node = helper.getNode("n1");
            const output = helper.getNode("out");

            const p = waitForMessage(output);
            node.receive({ payload: 42 });
            p.then(() => {
                assert.strictEqual(node.values.length, 1);

                // Input handler is async — wait for the reset to process
                node.receive({ context: "reset", payload: true });
                return new Promise(resolve => setTimeout(resolve, 50));
            }).then(() => {
                assert.strictEqual(node.values.length, 0);
                assert.strictEqual(node.lastAvg, null);

                // Next value starts a fresh window
                const p2 = waitForMessage(output);
                node.receive({ payload: 8 });
                return p2;
            }).then(msg => {
                assert.strictEqual(msg.payload, 8);
                done();
            }).catch(done);
        });
    });

    it("rejects out-of-range values", function(done) {
        helper.load(averageBlock, buildFlow("average-block", averageConfig()), function() {
            const node = helper.getNode("n1");

            // 150 is above maxValid=100 — should be rejected (no output sent)
            node.receive({ payload: 150 });
            setTimeout(() => {
                assert.strictEqual(node.values.length, 0);
                done();
            }, 100);
        });
    });
});