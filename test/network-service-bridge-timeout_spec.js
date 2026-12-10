const assert = require("assert");
const { helper, waitForMessage } = require("./test-helpers");
const bridgeNode = require("../nodes/network-service-bridge");

function flow(overrides = {}) {
    return [
        { id: "f1", type: "tab" },
        {
            id: "bridge", z: "f1", type: "network-service-bridge",
            startupDelay: 0, requestTimeout: 25, wires: [["out"]], ...overrides
        },
        { id: "out", z: "f1", type: "helper" }
    ];
}

function captureEvent(RED, eventName) {
    return new Promise(resolve => RED.events.once(eventName, resolve));
}

describe("network-service-bridge timeout cleanup", function() {
    afterEach(function(done) {
        helper.unload().then(() => done()).catch(done);
    });

    it("emits a timeout response when no reply arrives", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const bridge = helper.getNode("bridge");
                const out = helper.getNode("out");

                // Issue a read request that will never be answered
                const outbound = waitForMessage(out);
                const response = captureEvent(helper._RED, "pointReference:response");
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 7, requestId: "timeout-read"
                });
                await outbound;

                // Wait for the timeout to fire (requestTimeout is short in test config)
                const result = await response;
                assert.strictEqual(result.error, true);
                assert.strictEqual(result.requestId, "timeout-read");
                // Pending request should have been cleaned up
                assert.strictEqual(bridge.pendingRequests["timeout-read"], undefined);
                done();
            } catch (error) {
                done(error);
            }
        });
    });

    it("clears pending timeouts and flushes callers on close", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const bridge = helper.getNode("bridge");
                const out = helper.getNode("out");

                // Issue a read that will not be answered
                const outbound = waitForMessage(out);
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 8, requestId: "close-read"
                });
                await outbound;
                assert.ok(bridge.pendingRequests["close-read"]);

                // Capture the "Bridge closed" flush response
                const flushed = captureEvent(helper._RED, "pointReference:response");

                // Close the node — pending timeout should be cleared and caller flushed.
                // helper.unload() triggers each node's close handler.
                await helper.unload();

                const result = await flushed;
                assert.strictEqual(result.errorMessage, "Bridge closed");
                assert.strictEqual(result.requestId, "close-read");
                done();
            } catch (error) {
                done(error);
            }
        });
    });
});