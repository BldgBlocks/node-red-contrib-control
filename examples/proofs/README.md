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

### Scenario proofs (simulated time)

`*-scenario.json` flows are driven by the scenario harness
(`test/scenario-harness.js`) in simulated time — see `docs/CLOCK.md` for the
full strategy. Each has a matching `test/*_scenario_spec.js`:

- `latch-scenario.json` — set/reset latch with priority
- `thermistor-scenario.json` — resistance-to-temperature conversion
- `delay-scenario.json` — on/off delay with cancel
- `call-status-scenario.json` — HVAC call aggregation and status
- `and-debounce-scenario.json` / `or-debounce-scenario.json` — input debounce
- `pid-scenario.json` (+ `-integral`, `-deadband`, `-disabled` variants) — PID control
- `pid-physics-sim.json` — PID closed-loop against the physics plant model (BB-030)
- `pid-tuning-supervisor.json` — flow-level tuning policy: windowed BB-030 behavior score + 10% hysteresis gate deciding accept/reject of relay auto-tune results (BB-037, design in `docs/FIELD-TUNE-REPEATABILITY.md`); probe in `test/pid-tuning-supervisor_spec.js`
- `tstat-scenario.json` — thermostat call hysteresis and cycle counting
- `tstat-changeover-scenario.json` — changeover mode selection feeding tstat calls (pair proof)
- `network-lan-scenario.json` — bridge + point-read/point-write with a mocked remote device

Scenario flows use `startupDelay: 0` / `initWindow: 0` / `persistState: false`
where applicable so simulated-time assertions are deterministic and no disk
state is written during tests.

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
- Clock strategy: `docs/CLOCK.md`
- Scenario harness: `test/scenario-harness.js`