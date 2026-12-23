// ============================================================================
// Point Write - Write values to remote points via network bridge
// ============================================================================
// Sends write requests to a remote point through the selected network bridge.
// Supports priority levels (1-16) for BACnet-style priority arrays.
// Configurable input property to read value from msg.
// ============================================================================

module.exports = function(RED) {
    const utils = require('./utils')(RED);

    function NetworkPointWriteNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        // ====================================================================
        // Configuration
        // ====================================================================
        node.pointId = utils.int(config.pointId, 0);
        node.priority = utils.int(config.priority, 16);  // Default to lowest priority
        node.inputProperty = config.inputProperty || "payload";
        node.bridgeNodeId = config.bridgeNodeId || "";

        // ====================================================================
        // State tracking
        // ====================================================================
        let pendingWrite = null;       // requestId of the in-flight write
        let lastWriteTime = null;
        let lastWriteValue = null;
        let requestSequence = 0;
        let writeTimeout = null;       // Timeout guard for lost responses
        let cachedName = null;         // Point name from remote responses

        const WRITE_TIMEOUT_MS = 10000;

        // Clear any in-flight write timeout
        function clearWriteTimeout() {
            if (writeTimeout) {
                utils.clock.clearTimeout(writeTimeout);
                writeTimeout = null;
            }
        }

        // Start a timeout that fails the pending write if no response arrives
        function startWriteTimeout(requestId) {
            clearWriteTimeout();
            writeTimeout = utils.clock.setTimeout(() => {
                writeTimeout = null;
                if (pendingWrite !== requestId) return;  // Already resolved
                pendingWrite = null;
                const label = getPointLabel();
                const errorText = `Write timeout for ${label} #${node.pointId} (no response after ${WRITE_TIMEOUT_MS}ms)`;
                utils.setStatusError(node, `${label}: write timeout`);
                node.error(errorText);
                node.send({
                    payload: lastWriteValue,
                    pointId: node.pointId,
                    priority: node.priority,
                    action: "writeError",
                    error: "timeout",
                    timestamp: utils.clock.now()
                });
            }, WRITE_TIMEOUT_MS);
        }

        // ====================================================================
        // Helper: Resolve a display label for this point
        // ====================================================================
        function getPointLabel() {
            // Registry lookup via shared utility (name or path)
            let label = utils.getPointName(node.pointId);

            // Fall back to name cached from a remote response
            if (!label && cachedName) {
                label = cachedName;
            }

            if (!label) label = `Point #${node.pointId}`;
            return label;
        }

        // ====================================================================
        // Status refresh strategy:
        // 1. Event-driven: listen for registry updates and refresh immediately
        // 2. Event-driven: listen for remote discovery and cache point names
        // 3. Periodic: 10-minute interval with jitter to avoid thundering herd
        //    when many nodes deploy simultaneously
        // ====================================================================
        const STATUS_REFRESH_BASE_MS = 10 * 60 * 1000;  // 10 minutes
        const STATUS_REFRESH_JITTER_MS = 60 * 1000;      // up to 1 minute random offset
        
        // Listen for registry changes to refresh status immediately
        function onRegistryChanged(event) {
            // Only refresh if this event is for our point
            if (event.pointId === node.pointId) {
                utils.setStatusOK(node, getStatusText());
            }
        }
        RED.events.on("bldgblocks:network:registry-changed", onRegistryChanged);

        // Listen for remote discovery results to cache point names
        function onRemoteDiscovered(event) {
            const properties = event.networkProperties || {};
            // Search all stores for our point ID
            for (const storeName of Object.keys(properties)) {
                const paths = properties[storeName] || {};
                for (const path of Object.keys(paths)) {
                    const point = paths[path];
                    if (point.pointId === node.pointId) {
                        cachedName = point.path || point.name || path;
                        utils.setStatusOK(node, getStatusText());
                        return;
                    }
                }
            }
        }
        RED.events.on("bldgblocks:network:remote-discovered", onRemoteDiscovered);
        
        // Schedule periodic refresh with jitter to spread out load
        function scheduleStatusRefresh() {
            const jitter = Math.random() * STATUS_REFRESH_JITTER_MS;
            const delay = STATUS_REFRESH_BASE_MS + jitter;
            
            statusRefreshTimer = utils.clock.setTimeout(() => {
                utils.setStatusOK(node, getStatusText());
                scheduleStatusRefresh();  // Reschedule for next cycle
            }, delay);
        }
        
        // Start the periodic refresh cycle
        let statusRefreshTimer = null;
        scheduleStatusRefresh();

        // ====================================================================
        // Helper: Get status text
        // ====================================================================
        function getStatusText() {
            const label = getPointLabel();
            if (lastWriteValue !== null) {
                return `${label} @${node.priority}: ${lastWriteValue}`;
            }
            return `${label} @${node.priority}: (no writes)`;
        }

        // ====================================================================
        // Response handler - receives write confirmations from bridge
        // ====================================================================
        function responseHandler(response) {
            // Only process responses for this node
            if (response.sourceNodeId !== node.id) return;
            if (response.pointId !== node.pointId) return;
            // Correlate strictly by requestId so rapid writes to the same point
            // cannot cross-correlate responses.
            if (!pendingWrite || response.requestId !== pendingWrite) return;

            pendingWrite = null;
            clearWriteTimeout();

            if (response.error) {
                const label = getPointLabel();
                const errorText = `Write failed for ${label} #${node.pointId}: ${response.error}`;
                utils.setStatusError(node, `${label}: ${response.error}`);
                node.error(errorText);  // Show in debug panel
                node.send({
                    payload: lastWriteValue,
                    pointId: node.pointId,
                    priority: node.priority,
                    action: "writeError",
                    error: response.error,
                    timestamp: utils.clock.now()
                });
            } else {
                lastWriteTime = utils.clock.now();

                // Cache point name/path from the confirmation message metadata
                if (response.message) {
                    if (response.message.metadata) {
                        cachedName = response.message.metadata.path || response.message.metadata.name;
                    }
                }

                utils.setStatusChanged(node, getStatusText());
                node.send({
                    payload: lastWriteValue,
                    pointId: node.pointId,
                    priority: node.priority,
                    action: "writeConfirmed",
                    timestamp: lastWriteTime
                });
            }
        }

        // Register response listener
        RED.events.on("pointWrite:response", responseHandler);

        // Initial status
        utils.setStatusOK(node, getStatusText());

        // ====================================================================
        // Input handler
        // ====================================================================
        node.on("input", function(msg, send, done) {
            send = send || function() { node.send.apply(node, arguments); };

            // Guard against invalid msg
            if (!msg) {
                utils.setStatusError(node, "invalid message");
                if (done) done();
                return;
            }

            // ================================================================
            // Handle configuration commands via msg.context
            // ================================================================
            if (msg.hasOwnProperty("context")) {
                if (!msg.hasOwnProperty("payload")) {
                    utils.setStatusError(node, `missing payload for ${msg.context}`);
                    if (done) done();
                    return;
                }

                if (msg.context === "pointId") {
                    const newPointId = parseInt(msg.payload);
                    if (isNaN(newPointId) || newPointId < 0) {
                        utils.setStatusError(node, "invalid pointId");
                        if (done) done();
                        return;
                    }
                    node.pointId = newPointId;
                    utils.setStatusOK(node, getStatusText());
                    if (done) done();
                    return;
                }

                if (msg.context === "priority") {
                    const newPriority = parseInt(msg.payload);
                    if (isNaN(newPriority) || newPriority < 1 || newPriority > 16) {
                        utils.setStatusError(node, "priority must be 1-16");
                        if (done) done();
                        return;
                    }
                    node.priority = newPriority;
                    utils.setStatusOK(node, getStatusText());
                    if (done) done();
                    return;
                }

                if (msg.context === "release") {
                    // Release priority (write null to clear priority slot)
                    if (!node.bridgeNodeId) {
                        utils.setStatusError(node, "no bridge configured");
                        if (done) done();
                        return;
                    }

                    const requestId = `${node.id}-${utils.clock.now()}-${++requestSequence}`;
                    pendingWrite = requestId;
                    lastWriteValue = null;
                    startWriteTimeout(requestId);

                    utils.setStatusWarn(node, `#${node.pointId} @${node.priority}: releasing...`);

                    RED.events.emit("pointWrite:write", {
                        sourceNodeId: node.id,
                        bridgeNodeId: node.bridgeNodeId,
                        pointId: node.pointId,
                        priority: node.priority,
                        value: null,  // null = release
                        requestId: requestId
                    });

                    if (done) done();
                    return;
                }

                utils.setStatusWarn(node, "unknown context");
                if (done) done();
                return;
            }

            // ================================================================
            // Normal write - read value from configured input property
            // ================================================================
            if (!node.bridgeNodeId) {
                utils.setStatusError(node, "no bridge configured");
                if (done) done();
                return;
            }

            // Read value from input property
            let writeValue;
            try {
                writeValue = RED.util.getMessageProperty(msg, node.inputProperty);
            } catch (err) {
                utils.setStatusError(node, `invalid input property: ${node.inputProperty}`);
                if (done) done();
                return;
            }

            if (writeValue === undefined) {
                utils.setStatusError(node, `missing ${node.inputProperty}`);
                if (done) done();
                return;
            }

            // Track the value we're writing
            lastWriteValue = writeValue;

            // Generate unique request ID
            const requestId = `${node.id}-${utils.clock.now()}-${++requestSequence}`;
            pendingWrite = requestId;
            startWriteTimeout(requestId);

            // Show pending status
            utils.setStatusWarn(node, `#${node.pointId} @${node.priority}: writing ${writeValue}...`);

            // Emit write request to bridge
            RED.events.emit("pointWrite:write", {
                sourceNodeId: node.id,
                bridgeNodeId: node.bridgeNodeId,
                pointId: node.pointId,
                priority: node.priority,
                value: writeValue,
                requestId: requestId
            });

            if (done) done();
        });

        // ====================================================================
        // Cleanup on close
        // ====================================================================
        node.on("close", function(done) {
            RED.events.removeListener("pointWrite:response", responseHandler);
            RED.events.removeListener("bldgblocks:network:registry-changed", onRegistryChanged);
            RED.events.removeListener("bldgblocks:network:remote-discovered", onRemoteDiscovered);
            clearWriteTimeout();
            if (statusRefreshTimer) utils.clock.clearTimeout(statusRefreshTimer);
            pendingWrite = null;
            done();
        });
    }

    RED.nodes.registerType("network-point-write", NetworkPointWriteNode);
};
