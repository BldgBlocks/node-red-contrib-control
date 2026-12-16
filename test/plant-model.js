/**
 * Physics plant model — BB-030.
 *
 * A lightweight simulated "room" (or duct, or tank) so control loops get
 * live-looking feedback without real hardware. The owner's analogy: a ball
 * on a balance board in Unity — a mass that responds to actuator effort
 * with lag, capacity limits, and noise.
 *
 * Model: first-order lag with configurable gain, time constant, deadband,
 * disturbance, and noise. Deterministic under the shared bldgblocks clock
 * when driven by explicit dt (the caller advances the clock; the plant is
 * a pure function of state + input + dt).
 *
 *     dT/dt = (T_ambient + gain * effort - T) / tau
 *
 *   T          — process variable (e.g. room temperature)
 *   T_ambient  — drift target with no effort (envelope loss / solar gain)
 *   effort     — actuator output (e.g. PID 0-100% heating demand)
 *   gain       — PV units per 100% effort at steady state
 *   tau        — time constant in seconds (how lazy the mass is)
 *   deadband   — effort below this magnitude does nothing (valve stiction)
 *   noise      — amplitude of uniform random noise added to readings
 *   noiseSeed  — seed for a deterministic PRNG (mulberry32) so scenarios
 *                are reproducible; omit for zero noise
 *
 * Usage in a scenario spec:
 *   const plant = createPlant({ tau: 120, gain: 20, ambient: 40 });
 *   // per row: advance clock, read plant, inject into controller,
 *   //          then step plant with controller output
 *   const reading = plant.read();          // noisy sensor value
 *   plant.step(controllerOutput, dtSeconds);
 */

"use strict";

/** Deterministic 32-bit PRNG (mulberry32). Returns function in [0, 1). */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Create a plant instance.
 *
 * opts: {
 *   initial,        starting PV (default: ambient)
 *   ambient,        no-effort drift target (default 0)
 *   gain,           PV units per 100% effort at steady state (default 1)
 *   tau,            time constant seconds (default 60)
 *   deadband,       effort magnitude below which nothing happens (default 0)
 *   noise,          noise amplitude (default 0)
 *   noiseSeed,      PRNG seed for deterministic noise (default: none)
 *   effortMin,      clamp on effort interpretation (default 0)
 *   effortMax,      clamp on effort interpretation (default 100)
 *   disturbance,    amplitude of a periodic load offset added to the plant
 *                   target (PV units). Models real-world periodic offsets
 *                   the controller must reject: solar gain, occupancy,
 *                   envelope swings.
 *   disturbancePeriod, period of the offset in seconds (default 300)
 * }
 *
 * The periodic disturbance is what makes the sim worth tuning against: a
 * controller that settles to a fixed point still has to REACT to the offset
 * every cycle. Field-deployed self-tuning is judged on how well it handles
 * both the step response AND the periodic rejection.
 */
function createPlant(opts = {}) {
    const ambient = typeof opts.ambient === "number" ? opts.ambient : 0;
    const gain = typeof opts.gain === "number" ? opts.gain : 1;
    const tau = typeof opts.tau === "number" && opts.tau > 0 ? opts.tau : 60;
    const deadband = typeof opts.deadband === "number" ? opts.deadband : 0;
    const noise = typeof opts.noise === "number" ? opts.noise : 0;
    const effortMin = typeof opts.effortMin === "number" ? opts.effortMin : 0;
    const effortMax = typeof opts.effortMax === "number" ? opts.effortMax : 100;
    const disturbance = typeof opts.disturbance === "number" ? opts.disturbance : 0;
    const disturbancePeriod = typeof opts.disturbancePeriod === "number" && opts.disturbancePeriod > 0
        ? opts.disturbancePeriod : 300;

    let T = typeof opts.initial === "number" ? opts.initial : ambient;
    let elapsed = 0; // seconds of simulated time stepped so far
    const rand = typeof opts.noiseSeed === "number" ? mulberry32(opts.noiseSeed) : null;

    /** Periodic load offset at the current elapsed time (sine, PV units). */
    function disturbanceAt(tSeconds) {
        if (disturbance === 0) return 0;
        return disturbance * Math.sin((2 * Math.PI * tSeconds) / disturbancePeriod);
    }

    return {
        /** True process variable (what the physics says). */
        get trueValue() { return T; },

        /** Sensor reading: true value + deterministic noise (if seeded). */
        read() {
            if (noise > 0 && rand) {
                return T + (rand() * 2 - 1) * noise;
            }
            return T;
        },

        /**
         * Advance the plant by dtSeconds under the given effort.
         * Effort is clamped to [effortMin, effortMax]; magnitudes below
         * deadband are treated as zero (stiction). The periodic
         * disturbance is added to the target at the midpoint of the step.
         */
        step(effort, dtSeconds) {
            if (!(dtSeconds > 0)) return T;
            let e = typeof effort === "number" && Number.isFinite(effort) ? effort : 0;
            e = Math.max(effortMin, Math.min(effortMax, e));
            if (Math.abs(e) < deadband) e = 0;
            const mid = elapsed + dtSeconds / 2;
            const target = ambient + disturbanceAt(mid) + gain * (e / 100);
            // Exponential integrator: exact solution of dT/dt = (target - T)/tau
            const alpha = 1 - Math.exp(-dtSeconds / tau);
            T = T + (target - T) * alpha;
            elapsed += dtSeconds;
            return T;
        },

        /** Snapshot for assertions/critique. */
        snapshot() {
            return { T: T, ambient: ambient, gain: gain, tau: tau, elapsed: elapsed };
        },
    };
}

/**
 * Behavior presets (owner: "slow, fast, noisy").
 * Each returns plant opts for a first-order thermal plant around ambient 40.
 */
const PRESETS = {
    slow: { ambient: 40, gain: 20, tau: 300, deadband: 0, noise: 0 },
    fast: { ambient: 40, gain: 20, tau: 30, deadband: 0, noise: 0 },
    noisy: { ambient: 40, gain: 20, tau: 120, deadband: 0, noise: 0.5, noiseSeed: 42 },
    stiction: { ambient: 40, gain: 20, tau: 120, deadband: 5, noise: 0 },
    // Periodic load (solar-gain style): ±3 PV units on a 300s cycle over a
    // medium-lag plant. The controller must track the swing, not just settle.
    periodic: { ambient: 40, gain: 20, tau: 120, deadband: 0, noise: 0, disturbance: 3, disturbancePeriod: 300 },
};

module.exports = { createPlant, PRESETS, mulberry32 };