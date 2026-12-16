# Field self-tune repeatability — variance tolerance design (BB-035)

> Status: design note, 2026-12-16. Companion to BB-032 probe 3
> (`test/pid-proving-ground_spec.js`). Implementation tickets filed at the
> bottom.

## Problem

In simulation, relay auto-tune repeatability is **exact**: the plant model uses
a seeded PRNG (mulberry32) and the harness uses a deterministic fake clock, so
the same seed produces the same gains run over run (probe 3 verifies this).

On real hardware none of that holds:

- Sensor noise is unseeded and non-Gaussian (draft, door openings, solar gain).
- Disturbances are aperiodic (occupancy, weather fronts).
- The plant itself drifts (damper positions, filter loading, envelope changes).

A field tuning loop will therefore **not** reproduce the same gains run over
run. If the node (or a flow around it) treats each tune result as gospel, the
gains will churn: every re-tune nudges Kp/Ki/Kd slightly, the process reacts
differently, the next tune nudges again. That churn is indistinguishable from
instability to an operator and can excite the loop.

## Design options considered

### Option 1 — Multiple passes + median/mean of gains
Run the relay tune N times, take the median (or trimmed mean) of the resulting
gain sets.

- **Pros:** simple, statistically sound, median rejects single bad runs.
- **Cons:** N× the disturbance time (each relay pass oscillates the process —
  unacceptable in an occupied space if N is large); median of 3 still leaves
  ~±30% gain variance on a noisy plant.

### Option 2 — Hysteresis gate on acceptance
Only accept a new gain set if its behavior score beats the current one by a
margin (e.g. >10%). Otherwise keep the current gains.

- **Pros:** cheap (one pass per decision), directly targets churn, works with
  any scoring function.
- **Cons:** does not by itself reduce variance — it only prevents *accepting*
  variance-driven changes; a genuinely better tune found on a lucky run is
  also rejected until it beats the margin.

### Option 3 — Longer score window
Require more data (longer observation window) before a tune decision is
trusted, so single noisy cycles cannot dominate the score.

- **Pros:** improves score reliability per decision.
- **Cons:** longer windows mean slower adaptation; does not bound variance.

## Chosen approach — combination: window + median-of-passes + hysteresis

The three options are complementary, not alternatives. Recommended design:

1. **Score window (Option 3):** the behavior score for a tune decision is
   computed over a window of at least **2× the ultimate period Tu** (or a
   floor of 10 minutes, whichever is larger). The existing BB-030 composite
   score (settle time + 10×overshoot + 20×periodic RMS) is computed over that
   window, not per-cycle. This is a flow-level concern — the node already
   exposes the diagnostics needed.

2. **Median of passes (Option 1, bounded):** when a re-tune is triggered,
   run **at most 3 relay passes** and take the **median** of (Kp, Ki, Kd) per
   parameter. Three passes bounds disturbance exposure; the median rejects one
   outlier run. Passes 2–3 are only run if the spread of pass 1 results
   exceeds a tolerance (see 3).

3. **Hysteresis gate (Option 2):** the median gain set is accepted only if
   its windowed behavior score beats the *currently deployed* gain set's score
   by **>10%**. Otherwise the node keeps current gains and reports
   "tune rejected: within hysteresis" so the operator knows a tune ran and was
   deliberately not applied.

### Why this combination

- Variance is bounded twice: median-of-3 rejects single-run outliers; the
  hysteresis gate rejects variance-driven *changes* even when the median
  itself wobbles.
- Disturbance exposure is bounded: ≤3 passes, and passes are skipped entirely
  when the first pass is already stable within tolerance.
- It degrades gracefully: on a quiet plant, pass 1 is accepted immediately
  (hysteresis rarely blocks a genuinely better tune because the improvement
  is usually >10%); on a noisy plant, churn is suppressed.

### Tolerances (starting values, to be tuned in the field)

| Parameter | Value | Rationale |
| --- | --- | --- |
| Score window | max(2×Tu, 10 min) | covers ≥2 full oscillation cycles |
| Max passes | 3 | bounds disturbance exposure |
| Pass-spread tolerance | 15% per gain | skip extra passes when stable |
| Hysteresis margin | 10% score improvement | rejects noise-level changes |

## Where this lives

- The **node** (pid-block) keeps relay auto-tune as-is: it measures Tu/Ku and
  computes Ziegler-Nichols gains. It gains optional pass-count + median
  support only if the flow requests multi-pass tuning (future ticket).
- The **score window + hysteresis gate** are flow-level: a tuning-supervisor
  flow collects diagnostics across the window, computes the BB-030 composite
  score, and decides accept/reject via `msg.context` gain updates. This keeps
  the node simple and the policy inspectable on the wiresheet (owner
  philosophy: meet at the wiresheet).
- The **proving ground** grows a probe: simulated unseeded noise (multiple
  seeds) verifying that the median+hysteresis policy produces fewer gain
  changes than single-pass acceptance.

## Implementation tickets

- **BB-036 (filed with this note):** multi-pass median tuning support in
  pid-block (optional `tunePasses` context parameter; median of per-pass
  gains; skip extra passes within spread tolerance).
- **BB-037 (filed with this note):** tuning-supervisor proof flow + proving
  ground probe (windowed BB-030 score, 10% hysteresis gate, multi-seed
  variance probe).

## Verification plan

1. Sim probe: run the tune policy over 5 different noise seeds; count gain
   changes under (a) single-pass acceptance, (b) median+hysteresis. Expect
   (b) ≤ (a), and (b) to converge to a stable gain set in ≥80% of seeds.
2. Control suite stays green (no node behavior change when feature unused).