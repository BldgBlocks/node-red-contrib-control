# Proof Flows

This directory contains Node-RED flows that serve as **proofs** of node behavior. Unlike automated tests (which verify code correctness through assertions), proof flows demonstrate observable behavior through importable Node-RED flows.

## Purpose

- **Visual verification**: Inspect node behavior in a live Node-RED runtime
- **Agent-accessible**: Agents can load flows and observe behavior programmatically
- **Documentation**: Examples of how nodes are intended to be used
- **Regression detection**: Catch behavior changes in a live runtime context

## Structure

Each proof flow file (`.json`) contains one or more Node-RED flows demonstrating specific node behavior. Flows are organized by category:

- `wave-blocks.json` — sine/triangle/sawtooth wave generation
- `ramp-block.json` — linear ramp behavior
- `boolean-coercion.json` — boolean type handling across logic nodes
- `context-handling.json` — context message handling and validation
- `timer-lifecycle.json` — timer cleanup and interval management

## Usage

### Importing into Node-RED

1. Open Node-RED editor
2. Click the menu (hamburger icon) → "Import"
3. Paste the flow JSON or select "Import from file"
4. Click "Import" to add the flow to your workspace
5. Deploy and observe behavior

### Using with Agents

Agents can load proof flows programmatically:

```javascript
const fs = require('fs');
const flowData = JSON.parse(fs.readFileSync('examples/proofs/wave-blocks.json', 'utf8'));
// Use Node-RED Admin API to inject flow
```

Or use the Node-RED Admin API to:
- Inject flows
- Observe node status messages
- Capture output messages
- Verify behavior matches expectations

## Creating New Proof Flows

1. Create a new `.json` file in this directory
2. Build the flow in Node-RED editor
3. Export the flow (menu → Export → Clipboard)
4. Save to this directory
5. Update this README with the new flow's purpose

## Flow Design Principles

- **Minimal**: Only include nodes necessary to demonstrate the behavior
- **Clear**: Use node names that explain what's being tested
- **Observable**: Ensure behavior is visible through status messages or output
- **Self-contained**: Flows should not depend on external configuration

## Example

See `wave-blocks.json` for a complete example demonstrating sine/triangle/sawtooth wave generation with various limits and periods.

## References

- Node-RED import/export: https://nodered.org/docs/user-guide/editor/workspace/import-export
- Verification plan: `../../VERIFICATION_PLAN.md`