const { helper } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");
const tstatBlock = require("../nodes/tstat-block");

const flowData = loadProofFlow("tstat-scenario.json");
const flow = shimFlow(flowData, ["tstat-block"]);
console.log("shimmed flow:", JSON.stringify(flow.map(n => ({ id: n.id, type: n.type, wires: n.wires }))));

helper.load([tstatBlock], flow, function(err) {
    console.log("load callback, err:", err);
    console.log("node exists:", !!helper.getNode("tstat-node"));
    helper.unload(() => { console.log("unloaded"); process.exit(0); });
});

setTimeout(() => { console.log("load callback NEVER FIRED"); process.exit(2); }, 5000);