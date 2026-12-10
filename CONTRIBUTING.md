# Contributing

Thanks for your interest in contributing! This library is a collection of Sedona-inspired stateful control nodes for Node-RED. This document covers the conventions that keep ~70 node types consistent.

## Getting Started

```bash
git clone <repo-url>
cd node-red-contrib-control
npm install
```

Requires Node.js >= 18. Tests run against an in-memory Node-RED runtime via `node-red-node-test-helper` — your live Node-RED instance is never touched.

## Project Layout

- `nodes/*.js` — node implementation (registration, input handler, lifecycle)
- `nodes/*.html` — paired editor UI and help text (one `<script>` per node type)
- `nodes/utils.js` — shared helpers, loaded as a singleton: `const utils = require('./utils')(RED);`
- `test/*_spec.js` — mocha specs; shared utilities in `test/test-helpers.js`
- `examples/examples.json` — importable demo flows

## Common Commands

```bash
npm test              # run all tests (mocha, test/**/*_spec.js)
npm run lint          # eslint nodes/ and test/
npm run test:coverage # coverage report via c8
```

Run these before opening a pull request. Lint must be error-free; the remaining unused-import warnings in tests are known and non-blocking.

## Node Conventions

### Shared helpers (`nodes/utils.js`)

Prefer the shared utilities over hand-rolled logic:

- `utils.num(value, fallback)` / `utils.int(value, fallback)` — **never** use `parseFloat(x) || fallback` or `parseInt(x) || fallback`. The `||` pattern clobbers a legitimate `0`. ESLint enforces this mechanically.
- `utils.validateSlotCount(...)` and `utils.MAX_SLOTS` — slot-count validation (max 64).
- `utils.validateTaggedMsg(node, msg)` — validates the `{context, payload}` message shape and sets status on failure; returns `{valid, context, payload, error}`.
- `utils.evalNumeric(...)`, `utils.evalBool(...)`, `utils.evalEnum(...)` — promise wrappers around `evaluateNodeProperty` for typed-input config values, with coercion and a fallback on failure.
- `utils.setStatusOK/Changed/Unchanged/Error/Warn/Busy` — the only way to update node status.

### Message protocol

Most nodes accept tagged messages: `msg.context` identifies the input slot, `msg.payload` carries the value. Check for the tag with `msg.hasOwnProperty("context")`. Nodes should use `RED.util.cloneMessage(msg)` before mutating and `RED.util.setMessageProperty` for dynamic paths.

### Lifecycle

- Always call `done()` (or its callback equivalent) on every path, including early returns.
- Clear timers and listeners in the node's `close` handler; guard any async callbacks against post-close execution (see `history-buffer.js` for the pattern).
- If a node's input handler is asynchronous (property evaluation via promises), make sure tests wait a tick before asserting internal state.

## Error Handling

This library follows a **hybrid** error-handling approach, chosen to keep the editor usable for operators while still surfacing genuine faults to developers:

- **User-facing validation errors** (missing `msg.context`, wrong payload type, invalid configuration value, unresolvable typed input): the node sets a red/amber **status** on itself describing the problem and drops the message. It does **not** call `node.error()`, because these are expected conditions in a live flow (e.g., a tagged input hasn't arrived yet) and would otherwise flood the debug sidebar.
- **Internal errors** (file I/O failures, property-evaluation exceptions, network timeouts, unexpected exceptions in handlers): the node sets a status **and** calls `node.error()` so the failure is recorded in the debug sidebar and can be caught by a `catch` node wired into the flow.
- Nodes never throw out of their input handler; every failure path ends with a status change and, where appropriate, `done()` so the flow keeps running.

## Editor & Help Text

- Every node type needs a help section following the structure in `examples/NODE_RED_STYLE_GUIDE.md` (Introduction, Inputs, Outputs, Details, References).
- In `oneditprepare`, always apply fallbacks for missing/invalid saved values (e.g., `if (node.debounceMs === undefined || isNaN(parseInt(node.debounceMs, 10))) { $("#node-input-debounceMs").val(500); }`) so nodes edited from older flows still behave.
- Keep help text honest: document debounce behavior, reset semantics, and status meanings.

## Tests and Verification

### Automated Tests

- One spec file per node: `test/<node-name>_spec.js`.
- Use the helpers in `test/test-helpers.js`: `buildFlow(type, config, id, outputs)`, `waitForMessage`, `collectMessages`, `sendTagged`, `sendPayload`, `expectNoMessage`, `wait`.
- For multi-output nodes, listen on the correct output helper (e.g., `helper.getNode("out2")`).
- Call `await helper.unload()` to trigger node `close` handlers when testing cleanup.
- Aim for behavior tests, not implementation tests: what the node emits and what status it shows.

### Proof Flows

- **Proof flows** live in `examples/proofs/` and demonstrate node behavior through importable Node-RED flows.
- Unlike automated tests (which verify code correctness), proof flows provide visual verification and can be used by agents to observe behavior in a live runtime.
- See `examples/proofs/README.md` for the proof flow strategy and `VERIFICATION_PLAN.md` for the full verification approach.
- When adding a new node, consider creating a proof flow to demonstrate its behavior.

## Pull Requests

- One logical change per PR/commit where practical.
- Keep `npm test` green and `npm run lint` error-free.
- Update help text and, if behavior changes, the relevant spec files.
- Use version control for history — don't leave commented-out code behind.