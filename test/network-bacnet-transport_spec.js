const assert = require("assert");
const bacnet = require("../nodes/network-bacnet-transport");

describe("network-bacnet-transport", function() {

    describe("rangeForPointId", function() {
        it("maps ranges to categories", function() {
            assert.strictEqual(bacnet.rangeForPointId(0), "physical");
            assert.strictEqual(bacnet.rangeForPointId(500), "physical");
            assert.strictEqual(bacnet.rangeForPointId(999), "physical");
            assert.strictEqual(bacnet.rangeForPointId(1000), "setpoint");
            assert.strictEqual(bacnet.rangeForPointId(1500), "setpoint");
            assert.strictEqual(bacnet.rangeForPointId(1999), "setpoint");
            assert.strictEqual(bacnet.rangeForPointId(2000), "network");
            assert.strictEqual(bacnet.rangeForPointId(2500), "network");
            assert.strictEqual(bacnet.rangeForPointId(2999), "network");
            assert.strictEqual(bacnet.rangeForPointId(3000), "virtual-logic");
            assert.strictEqual(bacnet.rangeForPointId(3500), "virtual-logic");
            assert.strictEqual(bacnet.rangeForPointId(3999), "virtual-logic");
            assert.strictEqual(bacnet.rangeForPointId(4000), "alarms");
            assert.strictEqual(bacnet.rangeForPointId(4500), "alarms");
            assert.strictEqual(bacnet.rangeForPointId(4999), "alarms");
            assert.strictEqual(bacnet.rangeForPointId(5000), "unassigned");
            assert.strictEqual(bacnet.rangeForPointId(65535), "unassigned");
        });

        it("rejects out-of-range and invalid ids", function() {
            assert.strictEqual(bacnet.rangeForPointId(-1), null);
            assert.strictEqual(bacnet.rangeForPointId(65536), null);
            assert.strictEqual(bacnet.rangeForPointId("abc"), null);
            assert.strictEqual(bacnet.rangeForPointId(undefined), null);
        });
    });

    describe("valueClassFor", function() {
        it("classifies booleans as binary and numbers as analog", function() {
            assert.strictEqual(bacnet.valueClassFor(true), "binary");
            assert.strictEqual(bacnet.valueClassFor(false), "binary");
            assert.strictEqual(bacnet.valueClassFor(0), "analog");
            assert.strictEqual(bacnet.valueClassFor(72.5), "analog");
            assert.strictEqual(bacnet.valueClassFor("text"), "unknown");
        });

        it("classifies type name strings", function() {
            assert.strictEqual(bacnet.valueClassFor("boolean"), "binary");
            assert.strictEqual(bacnet.valueClassFor("number"), "analog");
            assert.strictEqual(bacnet.valueClassFor("string"), "unknown");
        });
    });

    describe("resolveObjectType", function() {
        it("auto-assigns av/bv for writable points by data type", function() {
            assert.strictEqual(
                bacnet.resolveObjectType({ pointId: 300, writable: true, dataType: "number" }).objectType,
                "analogValue"
            );
            assert.strictEqual(
                bacnet.resolveObjectType({ pointId: 301, writable: true, dataType: "boolean" }).objectType,
                "binaryValue"
            );
        });

        it("infers ai/bi for read-only points by data type", function() {
            assert.strictEqual(
                bacnet.resolveObjectType({ pointId: 100, writable: false, dataType: "number" }).objectType,
                "analogInput"
            );
            assert.strictEqual(
                bacnet.resolveObjectType({ pointId: 101, writable: false, dataType: "boolean" }).objectType,
                "binaryInput"
            );
        });

        it("does not auto-assign physical outputs", function() {
            const resolved = bacnet.resolveObjectType({ pointId: 105, writable: true, dataType: "number" });
            assert.strictEqual(resolved.objectType, "analogValue");
            assert.strictEqual(resolved.explicit, false);
        });

        it("honors explicit physicalPoint opt-in for writable points (ao/bo)", function() {
            const analog = bacnet.resolveObjectType({ pointId: 105, writable: true, dataType: "number", physicalPoint: true });
            assert.strictEqual(analog.objectType, "analogOutput");
            assert.strictEqual(analog.explicit, true);
            const binary = bacnet.resolveObjectType({ pointId: 106, writable: true, dataType: "boolean", physicalPoint: true });
            assert.strictEqual(binary.objectType, "binaryOutput");
            assert.strictEqual(binary.explicit, true);
        });

        it("honors explicit physicalPoint opt-in for read-only points (ai/bi)", function() {
            const analog = bacnet.resolveObjectType({ pointId: 107, writable: false, dataType: "number", physicalPoint: true });
            assert.strictEqual(analog.objectType, "analogInput");
            assert.strictEqual(analog.explicit, true);
            const binary = bacnet.resolveObjectType({ pointId: 108, writable: false, dataType: "boolean", physicalPoint: true });
            assert.strictEqual(binary.objectType, "binaryInput");
            assert.strictEqual(binary.explicit, true);
        });

        it("falls back to av when data type is unknown", function() {
            const resolved = bacnet.resolveObjectType({ pointId: 500, writable: true, dataType: undefined });
            assert.strictEqual(resolved.objectType, "analogValue");
        });
    });

    describe("toBacnetRequest", function() {
        it("translates reads into ReadProperty with derived object type", function() {
            const request = bacnet.toBacnetRequest(
                { action: "read", pointId: 100, requestId: "r1" },
                { writable: false, dataType: "number" }
            );
            assert.strictEqual(request.action, "read");
            assert.strictEqual(request.bacnet.service, "readProperty");
            assert.strictEqual(request.bacnet.objectType, "analogInput");
            assert.strictEqual(request.bacnet.objectTypeid, bacnet.OBJECT_TYPE_IDS.analogInput);
            assert.strictEqual(request.bacnet.objectInstance, 100);
            assert.strictEqual(request.bacnet.propertyIdentifier, "presentValue");
            assert.strictEqual(request.requestId, "r1");
        });

        it("translates writes into WriteProperty with priority", function() {
            const request = bacnet.toBacnetRequest(
                { action: "write", pointId: 300, priority: 8, value: 72, requestId: "w1" },
                { writable: true, dataType: "number" }
            );
            assert.strictEqual(request.bacnet.service, "writeProperty");
            assert.strictEqual(request.bacnet.objectType, "analogValue");
            assert.strictEqual(request.bacnet.priority, 8);
            assert.strictEqual(request.bacnet.value, 72);
        });

        it("translates fallback priority into relinquish", function() {
            const request = bacnet.toBacnetRequest(
                { action: "write", pointId: 300, priority: "fallback", value: null, requestId: "w2" },
                { writable: true, dataType: "number" }
            );
            assert.strictEqual(request.bacnet.service, "relinquish");
            assert.strictEqual(request.bacnet.priority, null);
            assert.strictEqual(request.bacnet.value, null);
        });

        it("rejects invalid priorities", function() {
            assert.strictEqual(bacnet.toBacnetRequest(
                { action: "write", pointId: 300, priority: 0, value: 1, requestId: "w3" },
                { writable: true, dataType: "number" }
            ), null);
            assert.strictEqual(bacnet.toBacnetRequest(
                { action: "write", pointId: 300, priority: 17, value: 1, requestId: "w4" },
                { writable: true, dataType: "number" }
            ), null);
        });

        it("translates discovery into who-is", function() {
            const request = bacnet.toBacnetRequest({ action: "discover", requestId: "d1" }, null);
            assert.strictEqual(request.bacnet.service, "who-is");
            assert.strictEqual(request.requestId, "d1");
        });

        it("rejects invalid point ids and unknown actions", function() {
            assert.strictEqual(bacnet.toBacnetRequest({ action: "read", pointId: -5, requestId: "x" }, null), null);
            assert.strictEqual(bacnet.toBacnetRequest({ action: "read", pointId: 70000, requestId: "x" }, null), null);
            assert.strictEqual(bacnet.toBacnetRequest({ action: "bogus", pointId: 100, requestId: "x" }, null), null);
        });

        it("works without point metadata (falls back to defaults)", function() {
            const request = bacnet.toBacnetRequest({ action: "read", pointId: 100, requestId: "r2" }, null);
            assert.strictEqual(request.bacnet.objectType, "analogValue");
        });
    });

    describe("fromBacnetResponse", function() {
        it("translates successful reads into bridge protocol shape", function() {
            const response = bacnet.fromBacnetResponse({
                action: "read", requestId: "r1", pointId: 100, value: 72.5,
                bacnet: { objectType: "analogInput", objectInstance: 100 }
            });
            assert.strictEqual(response.value, 72.5);
            assert.strictEqual(response.status.code, "ok");
            assert.strictEqual(response.network.pointId, 100);
            assert.strictEqual(response.network.objectType, "analogInput");
        });

        it("translates errors into bridge protocol shape", function() {
            const response = bacnet.fromBacnetResponse({
                action: "read", requestId: "r1", pointId: 100,
                error: true, errorMessage: "object unknown"
            });
            assert.strictEqual(response.status.code, "error");
            assert.strictEqual(response.status.message, "object unknown");
            assert.strictEqual(response.value, null);
        });

        it("rejects null input", function() {
            assert.strictEqual(bacnet.fromBacnetResponse(null), null);
        });
    });
});