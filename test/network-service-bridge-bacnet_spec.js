const assert = require("assert");
const { helper, waitForMessage } = require("./test-helpers");
const bridgeNode = require("../nodes/network-service-bridge");

function flow(overrides = {}) {
    return [
        { id: "f1", type: "tab" },
        {
            id: "bridge", z: "f1", type: "network-service-bridge",
            startupDelay: 0, requestTimeout: 25, transport: "bacnet", wires: [["out"]], ...overrides
        },
        { id: "out", z: "f1", type: "helper" }
    ];
}

function captureEvent(RED, eventName) {
    return new Promise(resolve => RED.events.once(eventName, resolve));
}

describe("network-service-bridge (bacnet transport)", function() {
    afterEach(function(done) {
        helper.unload().then(() => done()).catch(done);
    });

    it("defaults to websocket transport when unset", function(done) {
        helper.load(bridgeNode, flow({ transport: undefined }), async function() {
            try {
                const bridge = helper.getNode("bridge");
                assert.strictEqual(bridge.transport, "websocket");
                done();
            } catch (error) { done(error); }
        });
    });

    it("translates outbound reads into BACnet ReadProperty shape", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const out = helper.getNode("out");
                const outbound = waitForMessage(out);
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 100, requestId: "bac-read-1"
                });
                const request = await outbound;
                assert.strictEqual(request.action, "read");
                assert.strictEqual(request.pointId, 100);
                assert.ok(request.bacnet, "outbound message carries bacnet translation");
                assert.strictEqual(request.bacnet.service, "readProperty");
                assert.strictEqual(request.bacnet.objectInstance, 100);
                done();
            } catch (error) { done(error); }
        });
    });

    it("translates outbound writes with priority into BACnet WriteProperty", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const out = helper.getNode("out");
                const outbound = waitForMessage(out);
                helper._RED.events.emit("pointWrite:write", {
                    bridgeNodeId: "bridge", sourceNodeId: "writer", pointId: 300,
                    priority: 8, value: 72, requestId: "bac-write-1"
                });
                const request = await outbound;
                assert.strictEqual(request.action, "write");
                assert.ok(request.bacnet);
                assert.strictEqual(request.bacnet.service, "writeProperty");
                assert.strictEqual(request.bacnet.priority, 8);
                assert.strictEqual(request.bacnet.value, 72);
                done();
            } catch (error) { done(error); }
        });
    });

    it("translates fallback writes into relinquish", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const out = helper.getNode("out");
                const outbound = waitForMessage(out);
                helper._RED.events.emit("pointWrite:write", {
                    bridgeNodeId: "bridge", sourceNodeId: "writer", pointId: 300,
                    priority: "fallback", value: null, requestId: "bac-write-2"
                });
                const request = await outbound;
                assert.ok(request.bacnet);
                assert.strictEqual(request.bacnet.service, "relinquish");
                done();
            } catch (error) { done(error); }
        });
    });

    it("routes BACnet-shaped inbound responses back to the requesting node", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const bridge = helper.getNode("bridge");
                const out = helper.getNode("out");

                const outbound = waitForMessage(out);
                const response = captureEvent(helper._RED, "pointReference:response");
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 101, requestId: "bac-read-2"
                });
                const request = await outbound;

                // Simulate a BACnet-style response arriving on the wire
                bridge.receive({
                    action: "read",
                    requestId: "bac-read-2",
                    pointId: 101,
                    value: 71.25,
                    bacnet: { service: "readProperty", objectType: "analogInput", objectInstance: 101 }
                });

                const result = await response;
                assert.strictEqual(result.value, 71.25);
                assert.strictEqual(result.error, false);
                done();
            } catch (error) { done(error); }
        });
    });

    it("routes BACnet-shaped error responses", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const bridge = helper.getNode("bridge");
                const out = helper.getNode("out");

                const outbound = waitForMessage(out);
                const response = captureEvent(helper._RED, "pointReference:response");
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 102, requestId: "bac-read-3"
                });
                await outbound;

                bridge.receive({
                    action: "read",
                    requestId: "bac-read-3",
                    pointId: 102,
                    error: true,
                    errorMessage: "object unknown"
                });

                const result = await response;
                assert.strictEqual(result.error, true);
                assert.strictEqual(result.errorMessage, "object unknown");
                done();
            } catch (error) { done(error); }
        });
    });

    it("passes management actions through untranslated", function(done) {
        helper.load(bridgeNode, flow(), async function() {
            try {
                const bridge = helper.getNode("bridge");
                const out = helper.getNode("out");
                const stats = waitForMessage(out);
                bridge.receive({ action: "getBridgeStats" });
                const result = await stats;
                assert.strictEqual(result.action, "bridgeStats");
                assert.ok(result.stats);
                done();
            } catch (error) { done(error); }
        });
    });

    it("websocket transport passes messages through unchanged", function(done) {
        helper.load(bridgeNode, flow({ transport: "websocket" }), async function() {
            try {
                const out = helper.getNode("out");
                const outbound = waitForMessage(out);
                helper._RED.events.emit("pointReference:read", {
                    bridgeNodeId: "bridge", sourceNodeId: "reader", pointId: 10, requestId: "ws-read-1"
                });
                const request = await outbound;
                assert.strictEqual(request.action, "read");
                assert.strictEqual(request.pointId, 10);
                assert.strictEqual(request.bacnet, undefined, "no bacnet translation for websocket");
                done();
            } catch (error) { done(error); }
        });
    });
});