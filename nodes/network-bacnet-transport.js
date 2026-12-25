// ============================================================================
// BACnet Transport - Translation layer for the network service bridge
// ============================================================================
// Translates bridge protocol messages (read/write/discover keyed by pointId)
// into BACnet-style object requests, and back again.
//
// Design decisions (see repo memory: bacnet-bridge-design):
// - pointId maps 1:1 to BACnet object instance numbers.
// - Object type is auto-assigned from the pointId range convention and the
//   point's data type. NO BACnet-specific fields live in the registry.
// - pointId range convention (human/agent reference, NOT code-enforced):
//     0-999       physical I/O
//     1000-1999   setpoints
//     2000-2999   network
//     3000-3999   virtual / logic
//     4000-4999   alarms / events
//     5000-65535  unassigned / experimental
//   Device-local points may overlay any block per-device (e.g., each ESP32
//   owns 0-999 on its own instance) - the convention is global-scoped by
//   default, device-local is a per-device choice, not a separate range.
// - Writable points default to av/bv/mv (analog/binary/multistate-value).
//   Direct physical outputs (ao/bo/mo) are an explicit opt-in via an
//   `physicalPoint` marker on the point (set via register node checkbox).
// - Priority array 1-16 + "fallback" maps to BACnet WriteProperty priority
//   and Relinquish.
// ============================================================================

const OBJECT_TYPE_IDS = {
    analogInput: 0,
    analogOutput: 1,
    analogValue: 2,
    binaryInput: 3,
    binaryOutput: 5,
    binaryValue: 13,
    multiStateInput: 19,
    multiStateOutput: 20,
    multiStateValue: 28
};

const OBJECT_TYPE_NAMES = {};
for (const [name, id] of Object.entries(OBJECT_TYPE_IDS)) {
    OBJECT_TYPE_NAMES[id] = name;
}

// pointId range -> category name (documentation/assignment-helper use)
const POINTID_RANGES = [
    { min: 0, max: 999, category: "physical" },
    { min: 1000, max: 1999, category: "setpoint" },
    { min: 2000, max: 2999, category: "network" },
    { min: 3000, max: 3999, category: "virtual-logic" },
    { min: 4000, max: 4999, category: "alarms" },
    { min: 5000, max: 65535, category: "unassigned" }
];

function rangeForPointId(pointId) {
    const pid = typeof pointId === "number" ? pointId : parseInt(pointId, 10);
    if (!Number.isInteger(pid) || pid < 0 || pid > 65535) return null;
    const range = POINTID_RANGES.find(r => pid >= r.min && pid <= r.max);
    return range ? range.category : null;
}

// Classify a JS value or type name into a BACnet value class.
// Accepts actual values (true, 42) or type name strings ("boolean", "number").
function valueClassFor(value) {
    if (typeof value === "boolean") return "binary";
    if (typeof value === "number") return "analog";
    if (value === "boolean") return "binary";
    if (value === "number") return "analog";
    return "unknown";
}

// Decide the BACnet object name for a point.physicalPoint (bool) }
// Returns { objectType, objectTypeid, explicit } where explicit=true means
// the point was deliberately marked as a direct physical point.
//
// physicalPoint marks a point as direct hardware (a raw input piped to a
// network variable is still a physical ai). With the flag:
//   writable   -> ao/bo (drives hardware)
//   read-only  -> ai/bi (raw measurement, e.g. routed input)
// Without the flag, writable points are av/bv (setpoints/parameters) and
// read-only points still infer ai/bi from their data type.
function resolveObjectType(opts) {
    const cls = valueClassFor(opts.dataType);
    if (opts.physicalPoint) {
        if (opts.writable) {
            if (cls === "binary") return { objectType: "binaryOutput", objectTypeid: OBJECT_TYPE_IDS.binaryOutput, explicit: true };
            if (cls === "analog") return { objectType: "analogOutput", objectTypeid: OBJECT_TYPE_IDS.analogOutput, explicit: true };
        } else {
            if (cls === "binary") return { objectType: "binaryInput", objectTypeid: OBJECT_TYPE_IDS.binaryInput, explicit: true };
            if (cls === "analog") return { objectType: "analogInput", objectTypeid: OBJECT_TYPE_IDS.analogInput, explicit: true };
        }
        // multistate) return { objectType: "analogOutput", objectTypeid: OBJECT_TYPE_IDS.analogOutput, explicit: true };
        // multistate opt-in not resolvable without enum metadata; fall through
    }
    if (opts.writable) {
        if (cls === "binary") return { objectType: "binaryValue", objectTypeid: OBJECT_TYPE_IDS.binaryValue, explicit: false };
        if (cls === "analog") return { objectType: "analogValue", objectTypeid: OBJECT_TYPE_IDS.analogValue, explicit: false };
    }
    if (cls === "binary") return { objectType: "binaryInput", objectTypeid: OBJECT_TYPE_IDS.binaryInput, explicit: false };
    if (cls === "analog") return { objectType: "analogInput", objectTypeid: OBJECT_TYPE_IDS.analogInput, explicit: false };
    return { objectType: "analogValue", objectTypeid: OBJECT_TYPE_IDS.analogValue, explicit: false };
}

// Translate a bridge outbound request into a BACnet-style request.
// request: { action: "read"|"write"|"discover", pointId, priority, value }
// pointInfo: { writable, dataType, physicalPoint } (may be null when unknown)
// Returns the translated request, or null when untranslatable.
function toBacnetRequest(request, pointInfo) {
    if (!request || typeof request !== "object") return null;
    const pointId = typeof request.pointId === "number" ? request.pointId : parseInt(request.pointId, 10);

    if (request.action === "discover") {
        return {
            action: "discover",
            requestId: request.requestId,
            bacnet: { service: "who-is" },
            timestamp: request.timestamp
        };
    }

    if (!Number.isInteger(pointId) || pointId < 0 || pointId > 65535) return null;

    const info = pointInfo || {};
    const resolved = resolveObjectType({
        pointId,
        writable: !!info.writable,
        dataType: info.dataType,
        physicalPoint: !!info.physicalPoint
    });

    if (request.action === "read") {
        return {
            action: "read",
            pointId,
            requestId: request.requestId,
            bacnet: {
                service: "readProperty",
                objectType: resolved.objectType,
                objectTypeid: resolved.objectTypeid,
                objectInstance: pointId,
                propertyIdentifier: "presentValue"
            },
            timestamp: request.timestamp
        };
    }

    if (request.action === "write") {
        // "fallback" priority maps to BACnet Relinquish.
        const isRelinquish = request.priority === "fallback";
        let priority = null;
        if (!isRelinquish) {
            priority = Number(request.priority);
            if (!Number.isInteger(priority) || priority < 1 || priority > 16) return null;
        }
        return {
            action: "write",
            pointId,
            requestId: request.requestId,
            bacnet: {
                service: isRelinquish ? "relinquish" : "writeProperty",
                objectType: resolved.objectType,
                objectTypeid: resolved.objectTypeid,
                objectInstance: pointId,
                propertyIdentifier: isRelinquish ? "priorityArray" : "presentValue",
                priority,
                value: isRelinquish ? null : request.value
            },
            timestamp: request.timestamp
        };
    }

    return null;
}

// Translate a BACnet-style response back into the bridge protocol shape
// consumed by the bridge's inbound handler (network.pointId, value, status).
// response: { requestId, pointId, value?, status?, error?, errorMessage?, bacnet? }
function fromBacnetResponse(response) {
    if (!response || typeof response !== "object") return null;
    const pointId = typeof response.pointId === "number" ? response.pointId : parseInt(response.pointId, 10);

    // If already in bridge protocol shape (has status.code), pass through
    if (response.status && typeof response.status === "object" && response.status.code) {
        return response;
    }

    if (response.error) {
        return {
            action: response.action || "read",
            requestId: response.requestId,
            pointId: Number.isInteger(pointId) ? pointId : undefined,
            value: null,
            status: { code: "error", message: response.errorMessage || "BACnet error" },
            bacnet: response.bacnet || null,
            timestamp: response.timestamp || Date.now()
        };
    }

    const value = response.value !== undefined ? response.value : response.message?.value;
    return {
        action: response.action || "read",
        requestId: response.requestId,
        pointId: Number.isInteger(pointId) ? pointId : undefined,
        value,
        network: {
            pointId: Number.isInteger(pointId) ? pointId : undefined,
            objectType: response.bacnet?.objectType,
            objectInstance: Number.isInteger(pointId) ? pointId : undefined
        },
        status: { code: "ok" },
        bacnet: response.bacnet || null,
        timestamp: response.timestamp || Date.now()
    };
}

module.exports = {
    OBJECT_TYPE_IDS,
    OBJECT_TYPE_NAMES,
    POINTID_RANGES,
    rangeForPointId,
    valueClassFor,
    resolveObjectType,
    toBacnetRequest,
    fromBacnetResponse
};