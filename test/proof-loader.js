/**
 * Proof flow loader shim.
 *
 * Proof flows (examples/proofs/*.json) are written with normal Node-RED
 * nodes — inject, debug, and the bldgblocks nodes under demonstration.
 * The node-red-node-test-helper only understands a fixed set of node
 * types, so this shim transparently rewrites "observation" nodes for
 * the fake runtime:
 *
 *   - debug nodes  -> "helper" nodes (same id/wires, so wiring is intact)
 *   - inject nodes -> removed (agents drive injection via node.receive())
 *
 * The JSON files stay importable into a real Node-RED editor unchanged;
 * the shim only exists inside the test environment.
 */
const fs = require("fs");
const path = require("path");
const { helper } = require("./test-helpers");

const PROOFS_DIR = path.join(__dirname, "../examples/proofs");

/**
 * Load a proof flow JSON file.
 * @param {string} fileName - e.g. "wave-blocks.json"
 * @returns {Array} Flow array (unmodified, for reference/inspection)
 */
function loadProofFlow(fileName) {
    const flowPath = path.join(PROOFS_DIR, fileName);
    return JSON.parse(fs.readFileSync(flowPath, "utf8"));
}

/**
 * Rewrite a flow for the test helper runtime.
 * Debug nodes become helper nodes; inject nodes are dropped.
 * @param {Array} flow - Flow array from loadProofFlow()
 * @param {string[]} [keepTypes] - If given, only nodes whose type is in this
 *   list (plus "tab") are kept. The test helper silently fails to load a
 *   flow containing node types that were never registered, so tests that
 *   register only one node type must filter the rest out.
 * @returns {Array} Shimmed flow array ready for helper.load()
 */
function shimFlow(flow, keepTypes) {
    if (!keepTypes) {
        return shimNodes(flow.filter(node => node.type !== "inject"));
    }
    // Two-pass: first pass identifies kept nodes (by type) and their
    // direct wire targets (e.g. shimmed debug outputs), second pass keeps
    // them. Wire targets are followed transitively so chains like
    // tstat -> debug -> helper survive even when only the debug node is
    // wired to the watch node.
    const keptIds = new Set();
    flow.forEach(node => {
        if (node.type === "tab" || keepTypes.indexOf(node.type) !== -1) {
            keptIds.add(node.id);
        }
    });
    const wiredIds = new Set();
    let frontier = Array.from(keptIds);
    while (frontier.length) {
        const next = [];
        flow.forEach(node => {
            if (frontier.indexOf(node.id) === -1) return;
            (node.wires || []).forEach(w => (w || []).forEach(id => {
                if (!wiredIds.has(id)) {
                    wiredIds.add(id);
                    next.push(id);
                }
            }));
        });
        frontier = next;
    }
    const kept = flow.filter(node =>
        node.type !== "inject" &&
        (keptIds.has(node.id) || wiredIds.has(node.id)));
    return shimNodes(kept);
}

function shimNodes(flow) {
    return flow
        .map(node => {
            if (node.type === "debug") {
                const shimmed = Object.assign({}, node, { type: "helper" });
                delete shimmed.active;
                delete shimmed.tosidebar;
                delete shimmed.console;
                delete shimmed.tostatus;
                delete shimmed.complete;
                delete shimmed.targetType;
                delete shimmed.statusVal;
                delete shimmed.statusType;
                return shimmed;
            }
            return node;
        });
}

module.exports = {
    PROOFS_DIR,
    loadProofFlow,
    shimFlow
};