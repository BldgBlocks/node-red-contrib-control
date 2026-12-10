# Agent Verification with Proof Flows

Proof flows are the agent's "wire sheet viewer." A human watches wires light up
in the Node-RED editor; an agent observes the same thing by loading the flow
into a fake runtime, injecting messages, and reading outputs — the programmatic
equivalent of watching the debug sidebar.

## The model

1. **The flow JSON is the artifact.** Flows are written with normal Node-RED
   nodes (`inject`, `debug`, and bldgblocks nodes). They import cleanly into a
   real Node-RED editor for human verification.
2. **A shim adapts them for the fake runtime.** The test helper
   (`node-red-node-test-helper`) only understands a fixed set of node types, so
   `test/proof-loader.js` transparently rewrites flows for it:
   - `debug` nodes → `helper` nodes (same id and wires, so wiring is intact)
   - `inject` nodes → dropped (agents drive injection via `node.receive()`)
   - unregistered node types → filtered out (the helper silently fails to load
     a flow containing unknown types; pass `keepTypes` to shimFlow)
3. **The agent plays the role of the inject nodes and the debug sidebar.**
   It sends messages in, reads messages and status out, and compares against
   expectations.

## How to run a verification

```javascript
const { helper, waitForMessage, wait } = require("./test-helpers");
const { loadProofFlow, shimFlow } = require("./proof-loader");
const sineWave = require("../nodes/sine-wave-block");

const flowData = loadProofFlow("wave-blocks.json");
const flow = shimFlow(flowData, ["sine-wave-block"]); // keep only this node type

helper.load(sineWave, flow, function() {
    const sineNode = helper.getNode("sine-wave-node");
    const outNode = helper.getNode("sine-debug-node"); // debug node, shimmed

    // Attach the listener BEFORE injecting (race condition gotcha)
    waitForMessage(outNode).then(msg => {
        console.log("sine output:", msg.payload); // the "wire sheet" moment
    });

    sineNode.receive({ payload: 0 }); // the inject node's role
});
```

Key rules:

- **Listener before inject.** `node.receive()` emits synchronously; a listener
  attached afterwards never fires.
- **One node type per load.** Register only the node types present in the
  filtered flow, or pass all register functions to `helper.load`.
- **Status getter crashes.** `node.status()` cannot be read in the helper
  environment — replace it with a recording spy (see `trackStatus` in
  `test/wave-blocks_spec.js`).
- **`helper.unload()` in `afterEach`** to fire close handlers and stop timers.

## What an agent verification looks like in practice

An agent walks a scenario:

1. Load the flow (shimmed).
2. Inject a sequence of inputs — mimicking what a human would click on inject
   nodes, including context-tagged messages (`{ context: "target", payload: 50 }`).
3. After each input, read the outputs at the wired debug nodes and the node
   status (via spy).
4. Compare against the expected behavior documented in the flow's `info`
   field and the node's help text.
5. Report: pass/fail per observation, plus any surprises (unexpected outputs,
   missing outputs, status text that doesn't match reality).

Surprises are valuable: they are holes in the node's usage story. If an agent
cannot express a reasonable scenario with the available inputs and contexts,
that's a design finding worth filing.

## Current proofs

| Flow | Demonstrates |
|---|---|
| `wave-blocks.json` | sine/triangle/sawtooth generation, limits, periods, shared trigger |
| `ramp-block.json` | ramp start, context target/rate updates, reset |

Automated regression coverage for these flows lives in
`test/proof-flows_spec.js` — the same JSON files are loaded there, so edits to
a proof flow that break its behavior fail the test suite.