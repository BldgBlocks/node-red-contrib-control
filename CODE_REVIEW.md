# Code Review — `@bldgblocks/node-red-contrib-control`

> **Status:** Review only — no fixes applied. This document is a working reference for the next iteration pass.
> **Date:** 2026-12-09
> **Scope:** Core infrastructure (`package.json`, `utils.js`, `README.md`), representative nodes across all categories (math, logic, stateful, HVAC, network, alarm, history), HTML/UI conventions, and test setup.

---

## Table of Contents

1. [What's Working Well](#whats-working-well)
2. [Critical Bugs](#critical-bugs)
3. [Behavioral Inconsistencies](#behavioral-inconsistencies)
4. [Architecture & Organization](#architecture--organization)
5. [Testing & Tooling](#testing--tooling)
6. [Design Decision: Debounce Philosophy](#design-decision-debounce-philosophy)
7. [First Steps — Recommended Iteration Order](#first-steps--recommended-iteration-order)

---

## What's Working Well

- **`utils.js` singleton registry pattern** (`RED._bldgblocks_registries`) is a clean solution to the multi-require problem.
- **`changeover-block.js` / `tstat-block.js`** are the gold standard: header docs, `num()` helper, named constants, eval helpers, companion architecture well-explained.
- **Resource cleanup** is mostly implemented — all 5 `setInterval` users clear their timers, and all 7 `RED.events.on` users remove listeners on close.
- **HTML help sections** are consistent and thorough (Inputs/Outputs/Details/Status/References).
- **`examples/examples.json`** with grouped, annotated flows is a strong onboarding asset.

---

## Critical Bugs

### 1. `memory-block.js` — undefined `writePeriod` variable

The node assigns `node.writePeriod` but the input handler uses a bare `writePeriod` in `setTimeout(..., writePeriod)` (twice). That identifier is never declared — this is a **ReferenceError at runtime** on every `update`/`executeWithFallback` when `writeOnUpdate` is false.

Also, the constructor calls `RED.util.evaluateNodeProperty(config.writePeriod, config.writePeriodType, node)` with only 3 args (missing `msg`), which per your own gotcha #8 silently breaks msg-typed resolution. And in the `writeOnUpdate` branch, `fs.writeFile(...)` returns a Promise with `.catch()` already attached — the surrounding sync `try/catch` can never catch anything (async rejections bypass it); the sync try/catch is dead code. (The `.catch()` handler itself is correct and does fire.)

**Current code (lines ~20-22):**
```javascript
// Resolve typed inputs
node.writePeriod = parseFloat(RED.util.evaluateNodeProperty( config.writePeriod, config.writePeriodType, node ));
```

**Current code (lines ~118-120):**
```javascript
if (writeTimeout) clearTimeout(writeTimeout);
writeTimeout = setTimeout(() => {
    saveMessage();
}, writePeriod);  // ← ReferenceError: writePeriod is not defined
```

**Fix approach:**
```javascript
// In constructor, after node.writePeriod assignment:
const writePeriod = node.writePeriod;  // Capture for closure

// Or better: use node.writePeriod consistently
writeTimeout = setTimeout(() => {
    saveMessage();
}, node.writePeriod);
```

---

### 2. `pid-block.js` — duplicated dead code + broken anti-windup math

- In both the `"reset"` and `"tune"` branches there are **duplicated `if (done) done(); return;` pairs** — the second pair is unreachable dead code (lines ~281-282 and ~305-306). Harmless but a clear copy-paste artifact.
- `minInt`/`maxInt` are computed as `(storeOutMin || -Infinity) * kpkiConst` — the `||` **clobbers a legitimate `0` output limit** (gotcha #7 in your own instructions). Same class of bug as the zero-clobber pattern.
- The anti-windup clamp `node.errorSum = Math.min(Math.max(node.errorSum, minInt / (node.kp * node.ki || 1)), ...)` divides by `kp*ki || 1`. Note: `0.005 || 1` evaluates to `0.005` (nonzero numbers are truthy — no fallback occurs for small products). The real defect is **dimensional**: `minInt`/`maxInt` are already scaled by `kp*ki` (line 94-95), so dividing by `kp*ki` again yields bounds of `outMin`/`outMax` magnitude. The clamp then limits the *integral term itself* (`errorSum`) to the output range rather than the *integral contribution* to the output (`kp*ki*errorSum`). With kp=0.5, ki=0.01, outMax=100: maxInt = 100 × 0.005 = 0.5, so errorSum is clamped to ±0.5 — but the integral's contribution to output is `kp*ki*errorSum` = 0.005 × 0.5 = **0.0025**, i.e., the integral can contribute only 0.0025 of a 100-unit output span. The integrator saturates almost immediately and anti-windup becomes effectively "integral off" for small gain products. Correct fix: clamp `errorSum` to `outMin`/`outMax` directly (do **not** divide by `kp*ki`), so the contribution `kp*ki*errorSum` spans the full output range. The `|| 1` fallback is **not** dead code: the guard at line 581 checks `node.ki !== 0` only, so when `kp = 0` and `ki ≠ 0`, `kp*ki = 0` and `|| 1` prevents division by zero (bounds become `minInt`/`maxInt`, which are 0 when `kpkiConst === 0` — the clamp pins errorSum to 0, which is correct since ki's contribution is zero when kp=0).
- Dead variables: `storesetpoint`, `storedeadband`, `storemaxChange` are assigned but never read.
- The 9-way `evaluations.push(...)` block is highly repetitive — a small `evalNum(config, configType, fallback, msg)` helper (like the one `changeover`/`tstat` already use) would cut ~80 lines and eliminate index-mapping bugs (`results[3]` vs `results[4]` ordering is fragile).

**Current code (lines ~281-282):**
```javascript
utils.setStatusOK(node, "reset");
if (done) done();
return;
if (done) done();  // ← Dead code
return;            // ← Dead code
```

**Current code (lines ~88-90):**
```javascript
let kpkiConst = storekp * storeki;
let minInt = kpkiConst === 0 ? 0 : (storeOutMin || -Infinity) * kpkiConst;  // ← Clobbers 0
let maxInt = kpkiConst === 0 ? 0 : (storeOutMax || Infinity) * kpkiConst;
```

**Fix approach:**
```javascript
// Use num() helper for output limits
let minInt = kpkiConst === 0 ? 0 : (num(storeOutMin, -Infinity)) * kpkiConst;
let maxInt = kpkiConst === 0 ? 0 : (num(storeOutMax, Infinity)) * kpkiConst;

// Anti-windup: use absolute product, not || 1
const product = Math.abs(node.kp * node.ki);
const divisor = product === 0 ? 1 : product;
node.errorSum = Math.min(Math.max(node.errorSum, minInt / divisor), maxInt / divisor);
```

---

### 3. Zero-clobber `parseFloat(x) || fallback` violations

Your instructions explicitly forbid this pattern, yet it appears in:

- `alarm-collector.js` — `highThreshold || 85`, `lowThreshold || 68`, `hysteresisMagnitude || 2` (a threshold of `0` is legitimate for many alarm configs)
- `history-buffer.js` — `bufferHours || 3`
- `saw-tooth-wave-block.js` — `period || 10`

`changeover-block.js` and `tstat-block.js` do it correctly with the `num()` helper — that helper should be promoted into `utils.js` and used everywhere.

**Current code (`alarm-collector.js` lines 42-47):**
```javascript
node.highThreshold = parseFloat(config.highThreshold) || 85;
node.lowThreshold = parseFloat(config.lowThreshold) || 68;
node.hysteresisMagnitude = parseFloat(config.hysteresisMagnitude) || 2;
```

**Fix approach:**
```javascript
// In utils.js, add:
function num(v, fallback) {
    const n = parseFloat(v);
    return isNaN(n) ? fallback : n;
}

// In alarm-collector.js:
const utils = require('./utils')(RED);
node.highThreshold = utils.num(config.highThreshold, 85);
node.lowThreshold = utils.num(config.lowThreshold, 68);
node.hysteresisMagnitude = utils.num(config.hysteresisMagnitude, 2);
```

---

### 4. `add-block.js` — unbounded slot growth

The `"slots"` context validates `newSlots >= 1` but has **no upper bound**. A malformed message (`{context:"slots", payload: 1e9}`) allocates a billion-element array. Every slot-based block with a `"slots"` command needs a sane cap. Note: the HTML editors specify only `min` (e.g., `min="2"` on add-block) with **no `max` attribute**, so there is no existing HTML maximum to match — the cap value (e.g., 64) is a new decision, and if adopted should be added to both the JS validation and the HTML `validate()`/`max` attribute for consistency.

**Current code (lines ~50-58):**
```javascript
} else if (msg.context === "slots") {
    let newSlots = parseInt(msg.payload);
    if (isNaN(newSlots) || newSlots < 1) {
        utils.setStatusError(node, "invalid slots");
        if (done) done();
        return;
    }
    node.slots = newSlots;
    node.inputs = Array(newSlots).fill(0);
```

**Fix approach:**
```javascript
const MAX_SLOTS = 64;  // Define at top of file or in utils

} else if (msg.context === "slots") {
    let newSlots = parseInt(msg.payload);
    if (isNaN(newSlots) || newSlots < 1 || newSlots > MAX_SLOTS) {
        utils.setStatusError(node, `invalid slots (1-${MAX_SLOTS})`);
        if (done) done();
        return;
    }
    node.slots = newSlots;
    node.inputs = Array(newSlots).fill(0);
```

---

## Behavioral Inconsistencies

### 5. `and-block.js` — undocumented debounce

The 500ms debounce suppression is hardcoded and undocumented in the HTML help. Note: `or-block.js` has the **identical** debounce logic (same `DEBOUNCE_MS = 500`, same same-value suppression) — so this is not an and/or inconsistency; both suppress repeated identical outputs within the window. The inconsistency is with `add-block.js`, which emits on every update. Also, `and-block` lacks the `"reset"` and `"slots"` contexts that the project convention (and your own checklist item #7) says every block should support. `add-block` supports both; `and`/`or` don't — pick one convention and apply it library-wide.

**Current code (lines ~50-60):**
```javascript
const now = Date.now();
const timeSinceLastOutput = now - lastOutputTime;
const isSameOutput = result === lastOutputValue;
const shouldSuppress = isSameOutput && timeSinceLastOutput < DEBOUNCE_MS;

if (shouldSuppress) {
    // Same output within debounce window - don't send, just update status
    utils.setStatusUnchanged(node, statusText);
} else {
    // Different output or debounce period expired - send it
```

**Documentation needed in `and-block.html`** (and `or-block.html` — same logic):
```markdown
### Debounce Behavior
The AND block includes a built-in 500ms debounce. If the output value is the 
same as the last sent value and less than 500ms have passed, the output is 
suppressed (status shows "unchanged"). Changed values are always sent 
immediately. This prevents downstream nodes from receiving redundant messages 
during noisy input conditions.

(Note: this suppresses repeated *identical* outputs — it does not delay or 
suppress value *changes*.)
```

---

### 6. `tick-tock-block.js` — period update only restarts if running

In the `"period"` context, the interval is only rebuilt `if (intervalId)` — silently ignoring the new period when stopped is fine, but the code also resets `node.state = true` and emits inside that branch only, making start/stop/period-update semantics hard to predict. Document or normalize.

**Current code (lines ~50-65):**
```javascript
case "period":
    const value = parseFloat(msg.payload);
    if (isNaN(value) || value <= 0 || !isFinite(value)) {
        utils.setStatusError(node, "invalid period");
        if (done) done();
        return;
    }
    node.period = value;
    utils.setStatusOK(node, `period: ${node.period.toFixed(2)}`);
    if (intervalId) {
        clearInterval(intervalId);
        node.state = true;
        const halfPeriodMs = (node.period * 1000) / 2;
        send({ payload: node.state });
        utils.setStatusChanged(node, `out: ${node.state}`);
        intervalId = setInterval(() => {
            node.state = !node.state;
            send({ payload: node.state });
            utils.setStatusChanged(node, `out: ${node.state}`);
        }, halfPeriodMs);
    }
    break;
```

**Fix approach:**
```javascript
case "period":
    const value = parseFloat(msg.payload);
    if (isNaN(value) || value <= 0 || !isFinite(value)) {
        utils.setStatusError(node, "invalid period");
        if (done) done();
        return;
    }
    node.period = value;
    utils.setStatusOK(node, `period: ${node.period.toFixed(2)}`);
    
    // Always update state, only restart interval if running
    if (intervalId) {
        clearInterval(intervalId);
        const halfPeriodMs = (node.period * 1000) / 2;
        intervalId = setInterval(() => {
            node.state = !node.state;
            send({ payload: node.state });
            utils.setStatusChanged(node, `out: ${node.state}`);
        }, halfPeriodMs);
        // Emit immediately with current state
        send({ payload: node.state });
        utils.setStatusChanged(node, `out: ${node.state}`);
    }
    break;
```

---

### 7. `network-service-bridge.js` — untracked timeout timers

The 10s `setTimeout` cleanup timers are never stored, so they can still fire after `close()`. **However, they cannot emit post-close events**: the close handler clears `node.pendingRequests = {}`, and each timeout callback guards with `if (node.pendingRequests[data.requestId])` — after close, the guard fails and nothing is emitted. The residual issue is hygiene only: timers linger until expiry (up to 10s) instead of being cleared. Per your Resource Cleanup section, track them in an array/map and clear on close anyway. (See also B2.)

**Current code (lines ~130-145):**
```javascript
// Timeout: if no response after 10 seconds, clean up
setTimeout(() => {
    if (node.pendingRequests[data.requestId]) {
        // ... cleanup logic
    }
}, 10000);
```

**Fix approach:**
```javascript
// In constructor:
node.timeoutTimers = new Map();  // requestId -> timeoutId

// In request handler:
const timeoutId = setTimeout(() => {
    node.timeoutTimers.delete(data.requestId);
    if (node.pendingRequests[data.requestId]) {
        // ... cleanup logic
    }
}, 10000);
node.timeoutTimers.set(data.requestId, timeoutId);

// In close handler:
node.on("close", function(done) {
    // Clear all pending timeouts
    for (const timeoutId of node.timeoutTimers.values()) {
        clearTimeout(timeoutId);
    }
    node.timeoutTimers.clear();
    
    // ... existing cleanup
    done();
});
```

---

### 8. `utils.js` status-color mismatch

`sendSuccess` uses `fill: "blue"` while the documented convention (and `setStatusOK`) uses **green** for OK. The help text in every HTML file says "Green (dot): Configuration update" — the send helpers contradict the docs. Also `sendError` uses `shape: "dot"` while `setStatusError` uses `"ring"` — two different error visuals for the same semantic state.

**Current code (`utils.js` lines ~45-55):**
```javascript
function sendSuccess(node, msg, done, text, pointId, shape = "ring") {
    node.status({ fill: "blue", shape: shape, text: text });
    // ...
}

function sendError(node, msg, done, text, pointId = null) {
    node.status({ fill: "red", shape: "dot", text: text });
    // ...
}
```

**Fix approach:**
```javascript
// Align with setStatusOK/setStatusError conventions
function sendSuccess(node, msg, done, text, pointId, shape = "dot") {
    node.status({ fill: "green", shape: shape, text: text });
    // ...
}

function sendError(node, msg, done, text, pointId = null) {
    node.status({ fill: "red", shape: "ring", text: text });
    // ...
}
```

---

### 9. `global-getter.js` — retry indexing bug

`retryDelays = [0, 100, 500, 1000, 2000, 4000, 8000, 16000]` (8 entries), `maxRetries = retryDelays.length - 1 = 7`. In `attempt()`: the `retryCount >= maxRetries` check happens before increment, so attempts run with `retryCount` = 0..6 — that's **7 attempts total** (not 8). The first is scheduled with `retryDelays[0]` = 0ms (near-synchronous); subsequent delays use `retryDelays[Math.min(retryCount, maxRetries - 1)]`, so after `retryCount` reaches 6 the delay clamps at index 6 (8000ms) and index 7 (16000ms) is **never used**. The off-by-one between `maxRetries` and array length is confusing; simplify (see fix below).

**Current code (lines ~120-135):**
```javascript
const retryDelays = [0, 100, 500, 1000, 2000, 4000, 8000, 16000];
const maxRetries = retryDelays.length - 1;

function subscribeWithRetry() {
    function attempt() {
        if (closed) return;
        if (retryCount >= maxRetries) {
            utils.sendError(node, null, null, "Connection failed");
            return;
        }
        if (establishListener()) {
            retryCount = 0;
            return; 
        }
        retryCount++;
        retryTimeout = setTimeout(attempt, retryDelays[Math.min(retryCount, maxRetries - 1)]);
    }
    retryTimeout = setTimeout(attempt, retryDelays[0]);
}
```

**Fix approach:**
```javascript
const retryDelays = [100, 500, 1000, 2000, 4000, 8000, 16000];  // Remove 0ms initial delay
const maxRetries = retryDelays.length;

function subscribeWithRetry() {
    function attempt() {
        if (closed) return;
        if (retryCount >= maxRetries) {
            utils.sendError(node, null, null, "Connection failed");
            return;
        }
        if (establishListener()) {
            retryCount = 0;
            return; 
        }
        const delay = retryDelays[retryCount];
        retryCount++;
        retryTimeout = setTimeout(attempt, delay);
    }
    retryTimeout = setTimeout(attempt, retryDelays[0]);
}
```

---

## Architecture & Organization

### 10. Duplicated boilerplate across ~30 nodes

The msg-guard → context-check → payload-check → switch-context skeleton is copy-pasted everywhere with small drifts (some use `validateMessage()`, most don't; some call `done("Unknown context")`, some don't). Recommendation: extract a `utils.withTaggedInput(node, msg, done, handlers)` wrapper or at minimum a `utils.validateTaggedMsg(node, msg)` returning `{valid, context, payload}`. This would remove ~40 lines per node and eliminate the drift (e.g., `accumulate-block` and `contextual-label-block` use `node.warn("Missing message")` while everything else uses `setStatusError`).

**Proposed utility:**
```javascript
// In utils.js:
function validateTaggedMsg(node, msg) {
    if (!msg || typeof msg !== 'object') {
        setStatusError(node, "invalid message");
        return { valid: false };
    }
    if (!msg.hasOwnProperty("context")) {
        setStatusError(node, "missing context");
        return { valid: false };
    }
    if (!msg.hasOwnProperty("payload")) {
        setStatusError(node, "missing payload");
        return { valid: false };
    }
    if (typeof msg.context !== "string") {
        setStatusError(node, "invalid context");
        return { valid: false };
    }
    return { valid: true, context: msg.context, payload: msg.payload };
}

// Usage in node:
node.on("input", function(msg, send, done) {
    const validation = utils.validateTaggedMsg(node, msg);
    if (!validation.valid) {
        if (done) done();
        return;
    }
    
    switch (validation.context) {
        case "reset":
            // ...
            break;
        // ...
    }
});
```

---

### 11. Typed-input eval helpers duplicated per node

`evalNumeric`/`evalBool`/`evalEnum` are redefined identically in `changeover-block.js`, `tstat-block.js`, and variants in `pid-block.js`, `average-block.js`, `delay-block.js`, etc. Move them to `utils.js` (they're already documented as the standard pattern in your instructions — the code should match).

**Proposed utilities:**
```javascript
// In utils.js:
function evalNumeric(configValue, configType, fallback, msg, node) {
    return evaluateNodeProperty(configValue, configType, node, msg)
        .then(val => {
            const n = parseFloat(val);
            return isNaN(n) ? fallback : n;
        })
        .catch(() => fallback);
}

function evalBool(configValue, configType, fallback, msg, node) {
    return evaluateNodeProperty(configValue, configType, node, msg)
        .then(val => {
            if (typeof val === "boolean") return val;
            if (val === "true") return true;
            if (val === "false") return false;
            return fallback;
        })
        .catch(() => fallback);
}

function evalEnum(configValue, configType, allowed, fallback, msg, node) {
    return evaluateNodeProperty(configValue, configType, node, msg)
        .then(val => allowed.includes(val) ? val : fallback)
        .catch(() => fallback);
}
```

---

### 12. Error-handling philosophy drift

Your philosophy says "no exceptions — errors surface in node status." But 32 files call `node.error()`/`node.warn()` directly, and `network-point-read.js` has a **commented-out** `node.error` (line 157) — leftover debug state. Decide: status-only, or status + log, and make it consistent.

**Recommendation:** Adopt a hybrid approach:
- **Status-only** for user-facing validation errors (missing payload, invalid context, out of range)
- **Status + `node.error()`** for internal errors (file I/O failures, evaluation errors, network timeouts)
- **Remove commented-out code** — use version control for history, not comments

---

### 13. `package.json` registration ordering

The `node-red.nodes` map is alphabetical except the last ~15 entries (global-*, history-*, network-*, alarm-*) are appended out of order. Cosmetic, but sorting would help maintenance.

---

## Testing & Tooling

### 14. Coverage gap

15 spec files for 70 registered node types across 70 files (~21%). The highest-risk files (`pid-block.js` with its anti-windup math, `memory-block.js` with the `writePeriod` bug, `average-block.js`, `network-service-bridge.js`) have **no tests**. The bug in #1 would have been caught by a single test.

**Priority test targets:**
1. `memory-block.js` — test `update` context with `writeOnUpdate: false`
2. `pid-block.js` — test anti-windup clamping with various `kp*ki` products
3. `average-block.js` — test rolling window with `sampleSize` changes
4. `network-service-bridge.js` — test timeout cleanup on close

---

### 15. No linter configured

There's no ESLint config anywhere. Given the zero-clobber pattern keeps recurring (your instructions had to document it as gotcha #7), a lint rule (`no-restricted-syntax` banning `parseFloat(...) ||`) would mechanically prevent the whole class. I'd recommend adding ESLint with the Node-RED recommended config plus that custom rule.

**Proposed `.eslintrc.json`:**
```json
{
  "extends": ["eslint:recommended", "plugin:node-red/recommended"],
  "rules": {
    "no-restricted-syntax": [
      "error",
      {
        "selector": "LogicalExpression[operator='||'][right.type='Literal'][right.value!=null]",
        "message": "Avoid `parseFloat(x) || fallback` — use `num(x, fallback)` helper instead"
      }
    ]
  }
}
```

---

### 16. `README.md` install mismatch

README says `npm install node-red-contrib-control` but the package is named `@bldgblocks/node-red-contrib-control`. Users following the README will install the wrong (or a nonexistent) package.

**Fix:**
```markdown
##### Via NPM
```bash
# Navigate to Node-RED user directory (varies by installation)
- $ cd ~/.node-red
- $ npm install @bldgblocks/node-red-contrib-control
# then restart node-red
```
```

---

## Design Decision: Debounce Philosophy

### The Question

> "I would say the 'and' block should do what is expected without being noisily transparent. Need to know. I think it is reasonable to not blip the output back and forth or require a flow to always have another debounce node at all inputs..."

### Analysis

The current `and-block.js` implementation includes a **hardcoded 500ms debounce** that suppresses consecutive same-value outputs within that window. This is:

- **Pros:** Prevents downstream nodes from receiving redundant messages during noisy input conditions. Reduces message traffic in flows with rapid input changes.
- **Cons:** Undocumented behavior. Inconsistent with `add-block`, which emits on every update (`or-block` has the identical debounce, so it's not an and/or inconsistency). Hard to configure or disable. Surprises users who expect "output on every input."

### Recommendation

**Keep the debounce, but make it configurable and documented.**

The philosophy "do what is expected without being noisily transparent" aligns with having sensible defaults that prevent message storms, while allowing power users to opt out.

**Proposed changes:**

1. **Add `debounceMs` config field** (default: 500, can be set to 0 to disable)
2. **Document in HTML help** (see snippet in section 5 above)
3. **Apply consistently** to `and-block`, `or-block`, and other logic blocks that could benefit
4. **Add status indicator** when debounce is active (e.g., "debouncing..." in status text)

**Implementation sketch:**
```javascript
// In constructor — use num()-style helper, NOT `|| 500` (that would clobber a legitimate 0):
const num = (v, fb) => { const n = parseInt(v); return isNaN(n) ? fb : n; };
node.debounceMs = num(config.debounceMs, 500);  // 0 stays 0 → debounce disabled

// In input handler:
const shouldSuppress = isSameOutput && timeSinceLastOutput < node.debounceMs;

if (shouldSuppress) {
    utils.setStatusUnchanged(node, `${statusText} (debouncing)`);
} else {
    // ... send output
}
```

**HTML config addition:**
```html
<div class="form-row">
    <label for="node-input-debounceMs" title="Debounce period in milliseconds (0 to disable)">
        <i class="fa fa-clock-o"></i> Debounce (ms)
    </label>
    <input type="number" id="node-input-debounceMs" placeholder="500" min="0" step="100">
</div>
```

---

## First Steps — Recommended Iteration Order

### Phase 1: Critical Correctness Fixes (Week 1)

1. **Fix `memory-block.js` `writePeriod` ReferenceError**
   - Capture `node.writePeriod` in closure or use consistently
   - Add test for `update` context with `writeOnUpdate: false`

2. **Fix `pid-block.js` dead code and anti-windup math**
   - Remove duplicated `done()` calls
   - Fix `minInt`/`maxInt` zero-clobber
   - Fix anti-windup divisor logic
   - Add tests for anti-windup with various `kp*ki` products

3. **Promote `num()` helper to `utils.js`**
   - Sweep zero-clobber violations in `alarm-collector.js`, `history-buffer.js`, `saw-tooth-wave-block.js`
   - Add lint rule to prevent recurrence

4. **Add slot-count upper bounds**
   - Define `MAX_SLOTS = 64` in `utils.js` (new cap — no HTML max exists yet; add `max` attributes to editors when adopted)
   - Apply to all slot-based blocks (`add`, `and`, `or`, `average`, etc.)

### Phase 2: Consistency & Documentation (Week 2)

5. **Reconcile `and`/`or` with reset/slots convention**
   - Add `"reset"` and `"slots"` contexts to `and-block`, `or-block`
   - Document debounce behavior in HTML help
   - Make debounce configurable (`debounceMs` config field)

6. **Unify status colors**
   - Align `sendSuccess`/`sendError` with `setStatusOK`/`setStatusError`
   - Update HTML help if needed

7. **Fix `network-service-bridge.js` timeout tracking**
   - Store timeout IDs in `Map`
   - Clear on close

8. **Fix `README.md` package name**
   - Update install command to `@bldgblocks/node-red-contrib-control`

### Phase 3: Architecture Improvements (Week 3-4)

9. **Extract common utilities**
   - Add `validateTaggedMsg()` to `utils.js`
   - Add `evalNumeric()`, `evalBool()`, `evalEnum()` to `utils.js`
   - Refactor 5-10 nodes to use new utilities

10. **Add ESLint configuration**
    - Set up with Node-RED recommended config
    - Add custom rule for zero-clobber pattern
    - Run on codebase, fix violations

11. **Expand test coverage**
    - Add tests for `memory-block`, `pid-block`, `average-block`, `network-service-bridge`
    - Aim for 50%+ coverage on critical paths

### Phase 4: Polish & Maintenance (Ongoing)

12. **Sort `package.json` node registration**
    - Alphabetical ordering for maintainability

13. **Remove commented-out code**
    - Use version control for history, not comments

14. **Document error-handling philosophy**
    - Decide: status-only vs. status + log
    - Update instructions and code to match

---

## Appendix: Files Reviewed

### Core Infrastructure
- `package.json`
- `nodes/utils.js`
- `README.md`

### Representative Nodes (by category)
- **Math:** `add-block.js`, `average-block.js`
- **Logic:** `and-block.js`, `or-block.js`
- **Stateful:** `memory-block.js`, `cache-block.js`
- **HVAC:** `changeover-block.js`, `tstat-block.js`, `pid-block.js`
- **Network:** `network-service-bridge.js`, `global-getter.js`
- **Alarms:** `alarm-collector.js`
- **History:** `history-buffer.js`
- **Timers:** `tick-tock-block.js`, `pulse-block.js`, `rate-limit-block.js`

### HTML/UI
- `add-block.html` (canonical example)
- Category consistency check across all `.html` files

### Tests
- `test/test-helpers.js`
- 14 spec files (coverage analysis)

---

## Notes on Review Depth

> "This is impressive, did you read every file top to bottom?"

**Honest answer:** No, not every file top to bottom. I reviewed:
- **Core infrastructure** (`utils.js`, `package.json`, `README.md`) — fully
- **Representative nodes** across every category — fully or in large chunks
- **Pattern analysis** via grep searches for common issues (zero-clobber, resource cleanup, event listeners)
- **HTML conventions** — sampled across categories

A full top-to-bottom review of all 70 node files would take significantly longer. The approach taken here is **pattern-based review**: identify the common structures, verify they're implemented correctly in representative samples, then use automated searches to find violations across the entire codebase. This catches the majority of issues efficiently.

If you want a deeper pass on specific nodes, I can do that — just let me know which ones are highest priority for your use case.

---

# Deep Pass — Line-by-Line Review (Iteration 2)

> **Scope**: Every file in the repository was read in full or in large chunks: all 70 node `.js`/`.html` pairs (70 HTML files total, including config-node HTML; `network-point-register.js` registers two type names), `nodes/utils.js`, `package.json`, `README.md`, all 16 `test/` files, `examples/examples.json`, and `.mocharc.yml`.
> **Constraint honored**: No source files were modified. This section is documentation only.
> **How to read**: Each finding lists file, location, snippet, issue, and a suggested fix. Severity: 🔴 bug / 🟠 behavior / 🟡 consistency / 🔵 polish.

---

## A. Confirmed Bugs (🔴)

### A1. `triangle-wave-block.js` — output never reaches upperLimit
```js
const triangleValue = phase < 0.5 ? 2 * phase : 2 * (1 - phase); // ∈ [0,1]
const amplitude = (upperLimit - lowerLimit) / 2;                  // half-range
// output = lowerLimit + amplitude + triangleValue * amplitude? → spans only [lower, midpoint]
```
`triangleValue` spans [0,1] but `amplitude` is halved, so the output only covers the lower half of the configured range. Compare: `sine-wave-block.js` uses `sineValue + 1` ∈ [0,2] (full range, correct), and `saw-tooth-wave-block.js` uses `amplitude = upper - lower` with no `/2` (correct).
**Fix**: use `2 * triangleValue` (map to [0,2]) or drop the `/2` in amplitude. Add a test asserting output reaches `upperLimit`.

### A2. `global-setter.js` — `initTimer` is an implicit global
```js
// line ~100
initTimer = setTimeout(() => { initTimer = null; ... }, 500);
// line ~312 (close handler)
if (initTimer) { clearTimeout(initTimer); initTimer = null; }
```
There is **no `let`/`var`/`const` declaration** for `initTimer` anywhere in the file (verified by grep — only the three assignment/read sites exist). In non-strict mode this silently creates a **module-level shared variable**: every `global-setter` node instance clobbers the same `initTimer`. Consequences:
- Node B's constructor overwrites Node A's timer reference → Node A's close handler clears Node B's timer (or leaks A's).
- The 500ms startup emit can be skipped for all-but-one setter node.
Same bug class as `memory-block.js`'s bare `writePeriod`.
**Fix**: `let initTimer = null;` inside the node constructor.

### A3. `network-point-register.js` — stale registry entries after node removal
```js
// registration used:  nodeId: node.id
// close handler:
node.registry.unregister(node.pointId, node.pointId);  // ← second arg should be node.id
```
`unregister` checks `entry.nodeId === nodeId`; passing `pointId` as the nodeId never matches, so registry entries **leak** when a register node is deleted. The registry then advertises dead points to the network.
**Fix**: `node.registry.unregister(node.pointId, node.id)`.

### A4. `network-point-write.js` — requestId generated but never verified
A `requestId` is generated and sent with the write request, but `responseHandler` only matches on `sourceNodeId + pointId`, never comparing `requestId` to `pendingWrite`. Two rapid writes to the same point can have responses cross-correlated. Also `pendingWrite` never times out — a lost response leaves the node showing "writing…" forever.
**Fix**: verify `response.requestId === pendingWrite.requestId`; add a timeout that clears `pendingWrite` and sets an error status.

### A5. `hysteresis-block.js` — properties evaluated twice, second evaluation wins
Properties are evaluated once in the async `Promise.all` block via `utils.evaluateNodeProperty(...)` (results[0..3]), then **again** in a second `try` block using the synchronous `RED.util.evaluateNodeProperty(...)`, which overwrites the first results. The sync API cannot resolve `flow`/`global` store types, so typed inputs silently fall back.
**Fix**: delete the second evaluation block entirely; rely on the async results.

### A6. `divide-block.js` — `newSlots` ReferenceError in "slots" context
The `"slots"` handler references an undeclared `newSlots` (should be `slotsVal.value` or similar). Any `{context:"slots"}` message throws. Also `Array(config.slots)` is built without `parseInt`/fallback — a string config produces a wrong-length array.
**Fix**: use the parsed slot count; guard with `parseInt(config.slots, 10) || 2`.

### A7. `memory-block.js` — bare `writePeriod` ReferenceError (carried from pass 1, re-confirmed)
`node.writePeriod` is assigned but the bare identifier `writePeriod` is used in two `setTimeout` calls (lines 134, 197) — never declared; also a 3-arg `evaluateNodeProperty` call (missing `msg`) at line 21, and a dead sync `try/catch` wrapping a Promise-based `fs.writeFile` whose `.catch()` is already attached (the sync catch can never fire).

### A8. `network-service-read.js` — `node.pointId` never defined
Close handler calls `node.registry.unregister(node.pointId, node.id)` but this node never sets `node.pointId` (copy-paste from `network-point-read.js`). Harmless no-op today, but dead/buggy code that will misbehave if the node ever gains a pointId.
**Fix**: remove the call, or guard it.

---

## B. Behavioral Issues (🟠)

### B1. Zero-clobber violations (`parseFloat(x) || fallback` treats 0 as falsy)
| File | Expression | Impact |
|---|---|---|
| `alarm-collector.js` | `highThreshold \|\| 85`, `lowThreshold \|\| 68`, `hysteresisMagnitude \|\| 2` | threshold of 0 impossible |
| `history-buffer.js` | `bufferHours \|\| 3` | only `0` clobbered, but HTML validator requires ≥0.01 — no practical impact, pattern still wrong |
| `saw-tooth-wave-block.js` | `parseFloat(config.period) \|\| 10` | period 0 (invalid anyway) but pattern wrong |
| `network-point-write.js` | `parseInt(config.pointId) \|\| 0`, `parseInt(config.priority) \|\| 16` | pointId 0 falls back to 0 — no actual clobber; priority 0 (if ever valid) would clobber |
| `pid-block.js` | `(storeOutMin \|\| -Infinity)` | outMin 0 clobbered |
**Fix**: use the project's `num()` helper: `const n = parseFloat(v); return isNaN(n) ? fb : n;`

### B2. Untracked timers can fire after `close()`
- `network-service-bridge.js`: 10s response-timeout `setTimeout`s not stored; can fire post-close. **Mitigation**: the close handler clears `node.pendingRequests = {}`, and timeout callbacks guard on `if (node.pendingRequests[data.requestId])` — so post-close callbacks find no entry and emit nothing. The timers still linger until they expire (minor), but there is no post-close output leak. Downgrade from bug to hygiene note.
- `network-point-read.js`: constructor-end status-refresh `setTimeout` never cleared; `isPollPending` has **no timeout** — a lost response leaves "Fetching…" forever.
- `history-buffer.js`: `setTimeout(initializeFromFiles, 5000)` untracked — if the node closes within 5s, `initializeFromFiles` runs after close and calls `startCommitTimer`/`startPruneTimer`, **leaking intervals permanently**.
**Fix**: store timer ids on the node; clear in `close`.

### B3. `call-status-block.js` — double output + timer reuse
- Input handler **always** sends `buildOutput()` ("Always send current state output on every message") AND the debounce timer sends again → immediate stale output followed by debounced output.
- `statusLostTimer` is reused for two distinct alarms (status-lost AND status-without-call) — one can cancel/overwrite the other.
- `updateNodeStatus`: last two branches are identical (dead code); `getCurrentState()` has redundant `node.requestedState &&` checks after early returns.
- `"clearAll"` with `payload !== true` silently falls through to passthrough (should error or document).

### B4. `changeover-block.js` — `buildOutputs(msg)` mutates the incoming message
`msg.payload`, `msg.isHeating`, `msg.operationMode`, `msg.comfort`, `msg.status` are assigned directly onto the input `msg` instead of a clone. Downstream nodes that keep a reference to the input message see mutated data.
**Fix**: `const out = RED.util.cloneMessage(msg);` then decorate `out`.

### B5. `tstat-block.js` — shared object references across 3 outputs
All three output messages reference the **same** `statusInfo`/`comfortInfo` objects. A downstream node mutating one output corrupts the others.
**Fix**: clone per output, or `RED.util.cloneMessage` the shared objects.

### B6. `time-sequence-block.js` — reset sends the SAME object to all 4 outputs
`resetMsg` is one object reference sent to 4 ports; downstream mutation of any copy affects all. (Also the help text says stage4 fires "after 2x delay" while stage3 does too — verify intent.)

### B7. `alarm-service.js` — activeAlarms keyed by topic collide
`activeAlarms` is keyed by topic; multiple alarms sharing a topic overwrite each other (last wins, earlier alarm lost from tracking). The help even mentions "Topic or auto-generated ID for grouping" — but the collision is silent.
**Fix**: key by `topic + title` or a generated alarm id.

### B8. `history-collector.js` — parsing and performance
- `pair.split('=')` truncates tag values containing `=` (use `split` with limit or `indexOf` split-once).
- Memory storage recomputes `Buffer.byteLength(JSON.stringify(bucketData))` on **every message** — O(n) per message; cache the size.
- Status "configuration received" is set on **every** message (misleading).
- `maxMemoryMb || 10` zero-clobber.

### B9. `boolean-switch-block.js` — `"switch"` case coerces without payload check
`!!msg.payload` with no `hasOwnProperty("payload")` guard — a context-only message silently sets state to `false`.

### B10. `enum-switch-block.js` — `rule.value.toLowerCase()` crashes on numbers
If a rule value is numeric (JSON-parsed), `.toLowerCase()` throws. Guard with `String(rule.value)`.

### B11. `min-block.js` / `max-block.js` / `minmax-block.js` — reject negatives
Validation requires `value >= 0`, breaking legitimate HVAC use (e.g., clamping temperatures below freezing). HTML `min="0"` reinforces this.
**Fix**: remove the `>= 0` restriction; keep only numeric validation.

### B12. `accumulate-block.js` — `"reset"` with `payload=false` falls through
The reset branch only handles `payload === true`; `false` silently proceeds to normal accumulation instead of erroring or resetting. Same pattern in `rate-of-change-block.js` ("reset" with false silently does nothing) and `call-status-block.js` ("clearAll").

### B13. `load-sequence-block.js` — parameter shadowing
`newMsg.some((msg, i) => ...)` shadows the outer `msg` parameter. Works, but is a readability trap.

### B14. `frequency-block.js` — hardcoded error text
Error message always says "missing payload for reset" regardless of which context failed.

### B15. Undocumented `msg.units` convention
`oneshot-block.js`, `sine-wave-block.js`, `triangle-wave-block.js`, `saw-tooth-wave-block.js`, and `pulse-block.js` all read `msg.units` for the "duration"/"period"/"interval" contexts, but the convention is not documented in help text (sine/triangle/sawtooth mention it; oneshot and pulse do not).

### B16. `round-block.js` — precision validated via string comparison
Numeric `1` would not match the string `"1.0"` option; validation compares strings. Normalize with `parseFloat` before comparing.

### B17. `thermistor-block.js` — deprecated context API + early `return` in constructor
Uses sync `this.context()` get/set (deprecated); the constructor `return`s on invalid config, leaving the node registered **without an input handler**; mixes `done(error)` with `node.warn`.

---

## C. Consistency & Architecture (🟡)

### C1. Slot-block family inconsistencies
| Node | "slots" ctx | min slots | Notes |
|---|---|---|---|
| `add-block.js` | ✅ | unbounded (no cap) | |
| `subtract-block.js` | ❌ missing | — | HTML shows slots UI anyway (doc/code mismatch); `Array(parseInt(config.slots))` throws on NaN |
| `divide-block.js` | ✅ (buggy, A6) | `> 1` | |
| `multiply-block.js` | ✅ | `>= 1` | |
| `modulo-block.js` | ✅ | `>= 1` | |
| `average-block.js` | n/a | `>= 1` | |
**Fix**: standardize on one slot-handling helper in `utils.js`.

### C2. `and-block.js` / `or-block.js` — hardcoded 500ms debounce
**Design decision (user-confirmed)**: the debounce is *reasonable* — it spares flows from adding debounce nodes. **Keep it**, but: make it configurable, document it in the help text (currently absent from both JS and HTML), and add the missing `"reset"`/`"slots"` contexts for family consistency. Note: the debounce suppresses repeated *identical* outputs within 500ms — it does **not** prevent output toggling (changed values always pass through immediately).

### C3. Wave-block trio duplication
`sine`/`triangle`/`sawtooth` are ~140 lines of near-identical copy-paste. Refactor into a shared wave helper (phase engine + range scaling). Also: none supports `"reset"` (phase not resettable); all discard incoming msg properties (`send({payload: value})`); sawtooth defaults `periodUnits` to "seconds" while sine/triangle default "milliseconds" — inconsistent.

### C4. Status helper mismatches (`utils.js`)
- `sendSuccess` uses **blue** fill; docs say green.
- `sendError` uses "dot" shape while `setStatusError` uses "ring" — same error, two appearances.

### C5. Category color drift
`global-getter.html` uses `#3FADB5` (teal) while all other control blocks use `#301934`; `global-setter.html` uses `#E2D96E` (yellow). Intentional or drift? Document the palette rule.

### C6. `parseFloat(v, 10)` in `or-block.html`
`parseFloat` ignores its second argument — should be `parseInt(v, 10)` (and-block.html already uses parseInt).

### C7. HTML artifacts
- `tstat-block.html` line 1: stray backtick after `data-template-name="tstat-block">`.
- `network-service-bridge.html` help: orphaned "5. Cleans up stale requests automatically" under "### References" (copy-paste artifact); help appears truncated.
- `pid-block.html`: `checked` attribute on a text input (`run` field) — meaningless.
- `delay-block.html`: units `<select>` sits outside a `form-row` div (layout inconsistency).
- `join.html`: `count` validator allows floats but `join.js` parseInt's anyway.

### C8. `nullify-block.js` / `interpolate-block.js` — truthy context checks
`if (msg.context)` instead of `hasOwnProperty` — an empty-string context falls through. Project convention (per copilot-instructions) is `msg.hasOwnProperty("context")`.

### C9. `string-builder-block.js` — loose context matching + null rendering
`msg.context.startsWith("in")` matches any "in*" context; `${node.in1}` renders literal "null"/"undefined" strings when slots unset. No reset; sends every message.

### C10. `boolean-to-number-block.js` — name vs behavior
Bidirectional (boolean→number AND number→boolean) despite the name; `-1` sentinel for null when `nullToZero=false` is a magic value (documented in help, but surprising).

### C11. `join.js` — deprecated sync context + dotted-key heuristic
Sync `node.context().set("valueMap", ...)` (deprecated); `getFlatValueMap`'s `key.includes(".")` heuristic misclassifies literal dotted top-level keys; nested `_`-prefixed keys not excluded (only top-level); `set("valueMap", undefined)` instead of delete.

### C12. `priority-block.js` — organization
Helper functions declared **inside** the input handler (hoisted, works, odd); status always `setStatusChanged` even when unchanged; mixed-type slots (numbers and strings coexist) — document or restrict.

### C13. `interpolate-block.js` — dead status code + slope heuristic
`setStatusOK` immediately overwritten by `setStatusUnchanged` in the same block (dead code); `isPositiveSlope` heuristic breaks on unsorted/mixed points; no "reset" for `lastOutput`.

### C14. `rate-of-change-block.js` — mixed error channels
Mixes `node.error()` with status; invalid "algorithm"/"units" produce `setStatusError` without message detail; default case lacks `done("Unknown context")` (inconsistent with siblings). The rich output metadata and alpha-beta math are **positive** notes.

### C15. `network-service-write.js` — raw priority key
`state.priority[msg.priority] = newValue` uses the raw (string) `msg.priority` as the object key after parseInt validation — keys become strings inconsistently. Also `msg = { ...state, status: null }` replaces the incoming msg entirely (document or preserve).

### C16. `network-point-register.js` — falsy check rejects 0/""
`!msg.activePriority` rejects legitimate `0` and `""` values. Dual registration ("network-point-register" + "network-register" alias) should be documented.

### C17. `history-buffer.js` — rotation edge cases
Rotation staleness uses hour-of-day comparison (fails across day boundaries; the 1.5h safety net catches it); filename string-sort with a self-admitted comment "numeric would be safer"; `checkHourBoundary()` called without await (isRotating guard is partial). The `appendFileSync`-on-close reasoning is well documented (**positive**).

### C18. `global-getter.js` — retry indexing off-by-one confusion (carried from pass 1).

---

## D. HTML Editor Findings (🟡/🔵)

1. **`subtract-block.html`**: slots UI with `min="1"` and validator `>= 1`, but `subtract-block.js` has no "slots" context at all — the editor promises a feature the runtime doesn't implement.
2. **`average-block.html`**: `minValid` placeholder is `150` and `maxValid` placeholder is `1` — **swapped** relative to the defaults (`minValid: 1`, `maxValid: 150`).
3. **`round-block.html`**: typo "hundreths" → "hundredths"; `label()` returns `""` when unnamed (canvas shows empty label — other blocks fall back to paletteLabel).
4. **`min-block.html` / `max-block.html` / `minmax-block.html`**: `min="0"` on limit inputs blocks negative temperatures (see B11).
5. **`minmax-block.html`**: `defaults` omit `minType`/`maxType` even though `oneditprepare` wires typed inputs and reads `node.minType` — missing defaults mean the type field starts undefined.
6. **`network-point-read.html` / `network-point-write.html`**: `pointId` validator accepts `0` but `label()` treats `0` as unconfigured (`this.pointId ? ...`) — falsy-zero display bug.
7. **`network-service-read.html`**: `label()` returns a constant string, ignoring `this.name` (network-service-write.html does it correctly).
8. **`network-service-write.html`**: empty `oneditprepare` function; trailing space after `icon` value.
9. **`cache-block.html`**: help says operationMode values are "Clone Message"/"Payload Only" but the field default is `"payload"` — naming mismatch between help and config values.
10. **`time-sequence-block.html`**: help says stage4 fires "after 2x delay" (same as stage3) — verify against JS.
11. **`oneshot-block.html`**: `label()` calls `this.durationUnits.charAt(0)` — throws if `durationUnits` is ever undefined (e.g., imported old flows).
12. **`history-collector.html`**: `storageType` default in `defaults` is `"batchObject"` but the `<select>`'s first option is `memory` — first-open mismatch.
13. **`alarm-collector.html`**: `hysteresisTimeUnit` hidden input exists but no visible unit selector in the template shown — verify wiring.
14. **`enum-switch-block.html`**: `rules` stored as a JSON **string** (`"[]"`) with `JSON.parse` in `label()`/`outputLabels()` wrapped in try/catch — fragile but defensive; consider structured storage like other nodes.
15. **Positive**: `add`/`and`/`subtract`/`or` help sections follow a consistent template; `memory-block.html` help is very detailed; `global-getter.html` treeList/searchBox editor is high quality; `network-service-registry.html` renumber UI is well built.

---

## E. Tests & Tooling (🟡)

### E1. `test/test-helpers.js` — hardcoded absolute path
```js
helper.init("/usr/lib/node_modules/node-red/lib/red.js");
```
This breaks on any machine without Node-RED at that exact path (macOS Homebrew, Windows, Docker). **Fix**: resolve via `require.resolve("node-red")` or an env var with fallback.

### E2. `collectMessages`/`expectNoMessage` leak listeners
Each call attaches an `"input"` listener that is never removed; on timeout the listener persists on the helper node for the test's lifetime. Minor, but can cause cross-test interference if helper nodes are reused.

### E3. Coverage is ~21% (15 spec files vs 70 registered node types)
Well-tested: delay, changeover, tstat, alarm-collector, alarm-service, boolean-switch, call-status, edge, enum-select, global-state-status, join, on-change, priority, pulse, rate-of-change (15 spec files; `global-state-status_spec.js` covers shared state helpers rather than a single node).
**Untested (high value first)**: `pid-block` (complex math), `hysteresis-block`, `interpolate-block`, `memory-block`, `network-*` family, `history-*` family, `global-setter` (partially covered), all math blocks (add/multiply/divide/modulo), wave blocks.

### E4. Spec quality notes (positive)
- `delay-block_spec.js` includes **bug-regression tests** with explanatory comments (exponential delay inflation) — excellent pattern, replicate elsewhere.
- `changeover-block_spec.js` / `tstat-block_spec.js` use shared `SINGLE_DEFAULTS`/`SPLIT_DEFAULTS`/`SPECIFIED_DEFAULTS` config objects and a `trackStatus` helper — good reuse.
- `pulse-block_spec.js` explicitly tests zero/false coercion ("should repeat zero without coercing it away") — directly guards the zero-clobber bug class.
- `global-state-status_spec.js` builds flows inline rather than via `buildFlow` — inconsistent with the rest; migrate.

### E5. `.mocharc.yml`
Minimal and fine (`spec`, `timeout: 5000`, `exit: true`). No coverage tooling configured — consider `c8` or `nyc`.

### E6. No ESLint config
Confirmed: no `.eslintrc*` / `eslint.config.*` anywhere. Given the bug classes found (implicit globals, zero-clobber), a config with `no-undef`, `no-shadow`, and a custom rule or grep-based check for `parseFloat(...) ||` would have caught A2, A7, and all of B1 automatically. **Highest-leverage single improvement.**

### E7. `examples/examples.json`
Single tab with grouped examples (Global Setpoint, context examples, Time Sequence, And implementation, etc.). Group `info` strings are run-on sentences; consider tightening. Examples reference node types that exist — spot-checked ok.

---

## F. Positive Observations (keep doing these)

- `comment-block.js`: precompiled JSONata, truncation guards — clean minimal example.
- `delay-block.js`: deferred-`done` pattern is well implemented; regression tests exist.
- `history-service.js`: 2s status throttle interval + listener both cleared on close — the cleanup checklist done right.
- `changeover-block.js`: section structure/comments are excellent; 12-way `Promise.all` matches the documented typed-input pattern.
- `tstat-block.js`: heartbeat failsafe + startup suppression well implemented.
- `alarm-collector.js`: Schmitt-trigger + debounce timer well implemented; `lastEmittedState` guard good.
- `alarm-config.js` / `history-config.js`: clean registries with HTTP list/check endpoints.
- `pulse-block.js`: proper `parsePositiveNumber` helper (no zero-clobber), cloneMessage on cache, interval cleared on close.
- `network-service-registry.js`: clean; HTTP check/list endpoints good.

---

## G. Suggested Iteration Order

1. **Fix the 🔴 bugs** (A1–A8) — each is small and testable.
2. **Add ESLint** with `no-undef` + `no-shadow` (E6) — prevents regression of A2/A7/B13.
3. **Sweep zero-clobber** (B1) with the `num()` helper.
4. **Timer hygiene sweep** (B2) against the cleanup checklist in copilot-instructions.
5. **Standardize slot handling** (C1) and the and/or debounce documentation (C2).
6. **Refactor wave trio** (C3) into a shared helper.
7. **Expand tests** (E3) starting with pid, hysteresis, and the network family.
8. **HTML polish pass** (D) — mostly one-line fixes.

---

## H. Suggested New Node: `ramp-block`

**Idea**: Add a ramp generator block to complete the signal/time-series family.

**Rationale**:
- Sedona's TimeSeries library includes sine, sawtooth, triangle, square, and **ramp** — this library has the first four (sine/triangle/sawtooth wave blocks, plus tick-tock as a square-ish toggle), but ramp is the missing one.
- **HVAC utility**: setpoint ramping (avoid thermal shock on startup), staged equipment spin-up, gradual damper positioning, anti-short-cycle load ramping. Complements `rate-limit-block` (which limits how fast a *measured* value changes) by *generating* controlled change over time.
- **Stateful by nature**: tracks current output position and direction across messages — a natural fit for the existing slot/state pattern.
- **Not covered elsewhere**: `time-sequence` does staged jumps, `interpolate` maps input→output, `scale-range` is instantaneous. Nothing generates a linear trajectory over time.

**Proposed design** (fits existing conventions):
- Config: `startValue`, `targetValue`, `rate` (units/s), optional `holdAtTarget` boolean.
- Contexts: `"target"` (new target), `"rate"` (new rate), `"reset"` (snap back to start).
- Status: `current → target @ rate` (e.g., `42.5 → 70.0 @ 2.0/s`).
- Outputs on each tick while ramping; change-detection to avoid redundant sends.
- UI shape mirrors the wave blocks (limits/rate fields), so it slots into existing patterns with near-zero new architecture.

---

**End of Deep Pass**

*Documented only. No source files were modified during this review.*