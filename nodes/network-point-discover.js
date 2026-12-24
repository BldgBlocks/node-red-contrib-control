const fs = require('fs');
const path = require('path');
const os = require('os');

let resultsEndpointRegistered = false;

module.exports = function(RED) {
    const utils = require('./utils')(RED);

    // File-based persistence in ~/.node-red/.bldgblocks/control/ (matches
    // changeover-block and other control nodes). Independent of context store.
    const userDir = (RED.settings && RED.settings.userDir)
        || process.env.NODE_RED_HOME
        || path.join(os.homedir(), ".node-red");
    const stateDir = path.join(userDir, ".bldgblocks", "control");

    function discoveryStateFile(nodeId) {
        return path.join(stateDir, `discover-${nodeId}.json`);
    }

    function loadDiscoveryState(nodeId) {
        try {
            const file = discoveryStateFile(nodeId);
            if (fs.existsSync(file)) {
                return JSON.parse(fs.readFileSync(file, "utf8"));
            }
        } catch (e) { /* corrupt or missing - start fresh */ }
        return null;
    }

    function saveDiscoveryState(nodeId, data) {
        try {
            if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
            const file = discoveryStateFile(nodeId);
            const tempFile = `${file}.tmp`;
            fs.writeFileSync(tempFile, JSON.stringify(data), "utf8");
            fs.renameSync(tempFile, file);
        } catch (e) { /* best-effort */ }
    }

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, character => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[character]);
    }

    function resultsPage(result) {
        const properties = result?.networkProperties || {};
        const rows = [];
        for (const [scope, paths] of Object.entries(properties)) {
            for (const [key, point] of Object.entries(paths || {})) {
                rows.push(`<tr><td>${escapeHtml(scope)}</td><td>${escapeHtml(point.store)}</td><td>${escapeHtml(point.registry)}</td><td>${escapeHtml(point.path || key)}</td><td>${escapeHtml(point.type)}</td><td>${escapeHtml(point.pointId)}</td><td>${escapeHtml(point.writable)}</td></tr>`);
            }
        }
        const body = rows.length ? rows.join("") : '<tr><td colspan="7">No network points discovered.</td></tr>';
        return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Network Point Discovery</title><style>body{font:14px sans-serif;margin:24px;color:#202124;background:#fff}h1{margin:0 0 6px}p{color:#5f6368;margin:0 0 20px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #dadce0;padding:8px;text-align:left}th{background:#f1f3f4}tr:nth-child(even){background:#fafafa}@media (prefers-color-scheme:dark){body{color:#e8eaed;background:#202124}p{color:#bdc1c6}th,td{border-color:#5f6368}th{background:#303134}tr:nth-child(even){background:#292a2d}}</style></head><body><h1>Network Point Discovery</h1><p>${rows.length} point record${rows.length === 1 ? "" : "s"} found${result?.timestamp ? ` at ${escapeHtml(new Date(result.timestamp).toLocaleString())}` : ""}.</p><table><thead><tr><th>Scope</th><th>Store</th><th>Registry</th><th>Path</th><th>Type</th><th>Point ID</th><th>Writable</th></tr></thead><tbody>${body}</tbody></table></body></html>`;
    }

    // Flatten networkProperties into a sorted array of point records for the editor picker
    function flattenDiscoveredPoints(result) {
        const properties = result?.networkProperties || {};
        const points = [];
        for (const [scope, paths] of Object.entries(properties)) {
            for (const [key, point] of Object.entries(paths || {})) {
                points.push({
                    pointId: point.pointId,
                    path: point.path || key,
                    store: point.store,
                    type: point.type,
                    writable: point.writable
                });
            }
        }
        return points.sort((a, b) => (a.pointId ?? 0) - (b.pointId ?? 0));
    }

    if (!resultsEndpointRegistered && RED.httpAdmin) {
        resultsEndpointRegistered = true;
        RED.httpAdmin.get("/network-point-discover/:id/results", RED.auth.needsPermission("flows.read"), function(req, res) {
            const node = RED.nodes.getNode(req.params.id);
            if (!node || !node.discoveryResult) {
                res.status(404).send("No discovery results are available for this node.");
                return;
            }
            res.type("html").send(resultsPage(node.discoveryResult));
        });

        // JSON list of discovered points for editor pickers (read/write nodes).
        // Returns an empty array when discovery has not run yet.
        RED.httpAdmin.get("/network-point-discover/:id/points", RED.auth.needsPermission("flows.read"), function(req, res) {
            const node = RED.nodes.getNode(req.params.id);
            if (!node || !node.discoveryResult) {
                return res.json([]);
            }
            res.json(flattenDiscoveredPoints(node.discoveryResult));
        });

        // Editor-time discovery trigger: runs discovery on the deployed node
        // and responds with the point list when the result arrives (or times out).
        RED.httpAdmin.post("/network-point-discover/:id/run", RED.auth.needsPermission("flows.write"), function(req, res) {
            const node = RED.nodes.getNode(req.params.id);
            if (!node || typeof node.triggerDiscovery !== "function") {
                return res.status(404).json({ error: "Discovery node not found" });
            }
            if (node.pendingRequestId) {
                return res.status(409).json({ error: "Discovery already pending" });
            }

            let responded = false;
            const finish = (body) => {
                if (responded) return;
                responded = true;
                clearTimeout(timeout);
                node.off("editorDiscoveryComplete", onComplete);
                res.json(body);
            };
            const onComplete = (data) => {
                if (data.error) {
                    finish({ error: data.errorMessage || "Discovery failed" });
                } else {
                    finish({ points: flattenDiscoveredPoints(node.discoveryResult), timestamp: data.timestamp });
                }
            };
            const timeout = setTimeout(() => finish({ error: "Discovery timed out" }), 15000);

            node.on("editorDiscoveryComplete", onComplete);
            const started = node.triggerDiscovery();
            if (!started) {
                clearTimeout(timeout);
                node.off("editorDiscoveryComplete", onComplete);
                return res.status(409).json({ error: "Discovery could not start (check bridge)" });
            }
        });
    }

    function NetworkPointDiscoverNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        node.bridgeNodeId = config.bridgeNodeId;
        node.pendingRequestId = null;
        node.discoveryResult = null;
        node.requestSequence = 0;

        // Restore cached discovery results from file so the picker list
        // survives restarts and deploys.
        const saved = loadDiscoveryState(node.id);
        if (saved && saved.networkProperties) {
            node.discoveryResult = saved;
            const count = Object.values(saved.networkProperties || {})
                .reduce((total, paths) => total + Object.keys(paths || {}).length, 0);
            utils.setStatusOK(node, `Ready (${count} points cached)`);
        }

        const triggerDiscovery = function() {
            if (node.pendingRequestId) {
                utils.setStatusWarn(node, "Discovery already pending");
                return false;
            }
            if (!node.bridgeNodeId) {
                utils.setStatusError(node, "bridge missing");
                return false;
            }
            const requestId = `${node.id}_discover_${utils.clock.now()}_${++node.requestSequence}`;
            node.pendingRequestId = requestId;
            RED.events.emit('networkPointDiscover:request', {
                sourceNodeId: node.id,
                bridgeNodeId: node.bridgeNodeId,
                requestId: requestId
            });
            utils.setStatusUnchanged(node, "Discovering network points...");
            return true;
        };
        // Exposed for the editor-time "Run discovery" HTTP endpoint
        node.triggerDiscovery = triggerDiscovery;

        node.on("input", function(msg, send, done) {
            if (!msg || msg.action === undefined || msg.action === "discover") {
                triggerDiscovery();
            } else {
                send(msg);
            }
            if (done) done();
        });

        const responseHandler = function(data) {
            if (data.sourceNodeId !== node.id) {
                return;
            }
            if (data.requestId !== node.pendingRequestId) {
                return;
            }
            node.pendingRequestId = null;

            // Notify any editor-time "Run discovery" listener first
            if (data.error) {
                node.emit("editorDiscoveryComplete", { error: true, errorMessage: data.errorMessage });
            } else {
                node.emit("editorDiscoveryComplete", { error: false, timestamp: data.timestamp });
            }

            if (data.error) {
                utils.setStatusError(node, data.errorMessage || "Discovery failed");
                return;
            }
            node.discoveryResult = data.message;
            // Persist to file so the picker list survives restarts and deploys
            saveDiscoveryState(node.id, data.message);
            const count = Object.values(data.message.networkProperties || {})
                .reduce((total, paths) => total + Object.keys(paths || {}).length, 0);
            utils.setStatusChanged(node, `Discovered ${count} network points`);

            // Emit event so nodes referencing remote points (e.g. write nodes)
            // can learn point names/paths without polling
            if (RED.events && typeof RED.events.emit === "function") {
                RED.events.emit("bldgblocks:network:remote-discovered", {
                    sourceNodeId: node.id,
                    bridgeNodeId: node.bridgeNodeId,
                    networkProperties: data.message.networkProperties || {},
                    timestamp: data.timestamp
                });
            }

            node.send({
                action: "discoverResult",
                payload: data.message.networkProperties || {},
                networkProperties: data.message.networkProperties || {},
                timestamp: data.timestamp
            });
        };

        RED.events.on('networkPointDiscover:response', responseHandler);
        node.on("close", function(done) {
            RED.events.off('networkPointDiscover:response', responseHandler);
            done();
        });
        utils.setStatusOK(node, "Ready to discover");
    }

    RED.nodes.registerType("network-point-discover", NetworkPointDiscoverNode);
};