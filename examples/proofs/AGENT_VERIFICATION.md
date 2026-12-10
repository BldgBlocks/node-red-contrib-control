# Agent Verification with Proof Flows

This document explains how agents can load and verify proof flows in a fake (test) environment.

## Concept

Proof flows are Node-RED flow definitions (JSON) that can be loaded into a test environment using `node-red-node-test-helper`. This allows agents to:

1. **Load flows programmatically** — no live Node-RED instance needed
2. **Inject messages** — simulate triggers and observe outputs
3. **Verify behavior** — assert that outputs match expectations
4. **Check status** — verify node status messages

## How It Works

The test helper (`node-red-node-test-helper`) provides a fake Node-RED runtime. Agents can:

```javascript
const helper = require("node-red-node-test-helper");
const fs = require("fs");

// Load a proof flow
const flowData = JSON.parse(fs.readFileSync("examples/proofs/wave-blocks.json", "utf8"));

// Initialize helper
helper.init("/usr/lib/node_modules/node-red/lib/red.js");

// Load the flow
helper.load(registerFunction, flowData, function() {
    // Get nodes by ID
    const sineNode = helper.getNode("sine-wave-node");
    const debugNode = helper.getNode("sine-debug-node");
    
    // Inject a message
    sineNode.receive({ payload: 0 });
    
    // Listen for output
    debugNode.on("input", function(msg) {
        // Verify behavior
        console.log("Sine output:", msg.payload);
    });
});
```

## Example: Verifying Wave Blocks

Here's a complete example of how an agent would verify the wave-blocks proof flow:

```javascript
const assert = require("assert");
const helper = require("node-red-node-test-helper");
const fs = require("fs");
const sineWave = require("../../nodes/sine-wave-block");
const triangleWave = require("../../nodes/triangle-wave-block");
const sawToothWave = require("../../nodes/saw-tooth-wave-block");

describe("wave-blocks proof flow", function() {
    this.timeout(5000);
    
    let flowData;
    
    before(function() {
        flowData = JSON.parse(fs.readFileSync("examples/proofs/wave-blocks.json", "utf8"));
    });
    
    afterEach(function() {
        return helper.unload();
    });
    
    it("should generate sine wave output", function() {
        return new Promise((resolve, reject) => {
            helper.load(sineWave, flowData, function() {
                const sineNode = helper.getNode("sine-wave-node");
                const debugNode = helper.getNode("sine-debug-node");
                
                // Inject trigger
                sineNode.receive({ payload: 0 });
                
                // Wait for output
                debugNode.on("input", function(msg) {
                    try {
                        assert.ok(msg.payload >= 0 && msg.payload <= 100);
                        resolve();
                    } catch (err) {
                        reject(err);
                    }
                });
            });
        });
    });
    
    it("should generate triangle wave output", function() {
        return new Promise((resolve, reject) => {
            helper.load(triangleWave, flowData, function() {
                const triangleNode = helper.getNode("triangle-wave-node");
                const debugNode = helper.getNode("triangle-debug-node");
                
                triangleNode.receive({ payload: 0 });
                
                debugNode.on("input", function(msg) {
                    try {
                        assert.ok(msg.payload >= 10 && msg.payload <= 50);
                        resolve();
                    } catch (err) {
                        reject(err);
                    }
                });
            });
        });
    });
});
```

## Agent Workflow

1. **Load flow** — parse JSON, initialize helper, load flow
2. **Inject messages** — use `node.receive()` to trigger behavior
3. **Listen for outputs** — attach listeners to debug nodes or output helpers
4. **Assert behavior** — verify outputs match expectations
5. **Check status** — use `trackStatus()` spy to verify status messages
6. **Cleanup** — call `helper.unload()` to trigger close handlers

## Benefits

- **No live runtime needed** — runs in-memory via test helper
- **Fast** — no network overhead, no UI rendering
- **Deterministic** — same inputs always produce same outputs
- **Agent-accessible** — agents can load flows and verify behavior programmatically
- **Complements unit tests** — proof flows demonstrate end-to-end behavior

## Limitations

- **Not a replacement for unit tests** — proof flows demonstrate behavior, unit tests verify correctness
- **Requires node registration** — must register node types before loading flows
- **Limited to test helper capabilities** — some Node-RED features may not be available

## Future Enhancements

- **Flow validation** — ensure flows are importable before running
- **Agent API** — higher-level API for loading flows and verifying behavior
- **Flow generation** — automatically generate proof flows from node definitions