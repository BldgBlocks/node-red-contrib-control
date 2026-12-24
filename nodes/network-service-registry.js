module.exports = function(RED) {
    function parsePointId(value) {
        if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
            return null;
        }
        const pointId = typeof value === "number" ? value : Number(value);
        return Number.isInteger(pointId) && pointId >= 0 ? pointId : null;
    }
    
    function NetworkServiceRegistryNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        
        // Register this registry with utils for global lookup
        const utils = require('./utils')(RED);
        utils.registerRegistryNode(node);
        
        // The Map: { 101: { nodeId: "abc.123", writable: true, ... } }
        node.points = new Map();

        node.register = function(pointId, meta) {
            const pid = parsePointId(pointId);
            if (pid === null) return false;

            if (node.points.has(pid)) {
                const existing = node.points.get(pid);
                // Allow update if it's the same node
                if (existing.nodeId !== meta.nodeId) {
                    return false;
                }
                // Merge updates
                meta = Object.assign({}, existing, meta);
            }
            node.points.set(pid, meta);
            
            // Emit event so listener nodes can refresh their status immediately
            // (safe for test harnesses that don't provide RED.events)
            if (RED.events && typeof RED.events.emit === "function") {
                RED.events.emit("bldgblocks:network:registry-changed", {
                    registryId: node.id,
                    pointId: pid,
                    path: meta.path,
                    name: meta.name
                });
            }
            
            return true;
        };

        node.unregister = function(pointId, nodeId) {
            const pid = parsePointId(pointId);
            if (pid === null) return;
            if (node.points.has(pid) && node.points.get(pid).nodeId === nodeId) {
                node.points.delete(pid);
            }
        };

        node.lookup = function(pointId) {
            const pid = parsePointId(pointId);
            return pid === null ? undefined : node.points.get(pid);
        };

        // ================================================================
        // Remote point catalogs (populated by discovery)
        // Keyed by bridge node id: { bridgeId: { bridgeName, discoveredAt,
        //   points: { pointId: { pointId, path, store, type, writable, registry } } } }
        // ================================================================
        node.remotes = new Map();

        node.storeRemoteCatalog = function(bridgeId, bridgeName, networkProperties, timestamp) {
            if (!bridgeId || !networkProperties) return false;
            const points = {};
            for (const storeName of Object.keys(networkProperties)) {
                const paths = networkProperties[storeName] || {};
                for (const path of Object.keys(paths)) {
                    const point = paths[path];
                    const pid = parsePointId(point.pointId);
                    if (pid === null) continue;
                    // Point ID is authoritative; merge so repeated discovery
                    // refreshes names/paths without dropping the point.
                    points[pid] = Object.assign({}, points[pid], point, { pointId: pid });
                }
            }
            node.remotes.set(bridgeId, {
                bridgeId,
                bridgeName: bridgeName || "",
                discoveredAt: timestamp || Date.now(),
                points
            });
            if (RED.events && typeof RED.events.emit === "function") {
                RED.events.emit("bldgblocks:network:remote-catalog-updated", { bridgeId });
            }
            return true;
        };

        node.getRemoteCatalog = function(bridgeId) {
            return node.remotes.get(bridgeId) || null;
        };
    }
    RED.nodes.registerType("network-service-registry", NetworkServiceRegistryNode);

    // --- HTTP Endpoint for Editor Validation ---
    // Route: /network-point-registry/check/<RegistryID>/<PointID>/<CurrentNodeID>
    RED.httpAdmin.get('/network-point-registry/check/:registryId/:pointId/:nodeId', RED.auth.needsPermission('network-point-registry.read'), function(req, res) {
        const registryId = req.params.registryId;
        const checkId = parsePointId(req.params.pointId);
        const checkNodeId = req.params.nodeId;

        if (checkId === null) {
            return res.json({ status: "invalid", details: null });
        }
        
        // Find the specific Registry Config Node
        const regNode = RED.nodes.getNode(registryId);

        let entry = null;
        let result = "unavailable";
        let collision = false;

        if (!regNode) {
            // Registry exists in editor but not deployed yet, or doesn't exist
            return res.json({ status: result, warning: "Registry not deployed" });
        }

        // Check that specific registry for the ID
        if (regNode.points.has(checkId)) {
            entry = regNode.points.get(checkId);
            // Collision if ID exists AND belongs to a different node
            if (entry.nodeId !== checkNodeId) {
                collision = true;
            }
        }

        if (collision) {
            result = "collision";
        } else if (!collision && entry) {
            result = "assigned";
        } else{
            result = "available";
        }

        res.json({ status: result, details: entry });
    });


    RED.httpAdmin.get('/network-point-registry/list/:registryId', RED.auth.needsPermission('network-point-registry.read'), function(req, res) {
        const reg = RED.nodes.getNode(req.params.registryId);
        if (!reg) return res.json([]);  // Not deployed yet — return empty list

        // Convert Map to array
        const arr = [];
        for (const [pid, meta] of reg.points.entries()) {
            arr.push({ id: pid, ...meta });
        }
        res.json(arr);
    });

    // --- Remote Catalog Endpoints (for editor point pickers) ---
    // List all discovered remote catalogs for a registry
    // Route: /network-point-registry/remotes/:registryId
    RED.httpAdmin.get('/network-point-registry/remotes/:registryId', RED.auth.needsPermission('network-point-registry.read'), function(req, res) {
        const reg = RED.nodes.getNode(req.params.registryId);
        if (!reg || !reg.remotes) return res.json([]);

        const arr = [];
        for (const [bridgeId, catalog] of reg.remotes.entries()) {
            arr.push({
                bridgeId,
                bridgeName: catalog.bridgeName,
                discoveredAt: catalog.discoveredAt,
                pointCount: Object.keys(catalog.points).length
            });
        }
        res.json(arr);
    });

    // List all points in a remote catalog for a given bridge
    // Route: /network-point-registry/remote-points/:registryId/:bridgeId
    RED.httpAdmin.get('/network-point-registry/remote-points/:registryId/:bridgeId', RED.auth.needsPermission('network-point-registry.read'), function(req, res) {
        const reg = RED.nodes.getNode(req.params.registryId);
        if (!reg || !reg.remotes) return res.json([]);

        const catalog = reg.remotes.get(req.params.bridgeId);
        if (!catalog) return res.json([]);

        // Convert points object to sorted array
        const arr = Object.values(catalog.points).sort((a, b) => a.pointId - b.pointId);
        res.json(arr);
    });
};
