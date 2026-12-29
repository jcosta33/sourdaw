/**
 * Shared control-rate slew for device-parameter automation — the single source
 * of truth for the first-order exponential smoothing the live apply path runs
 * on every automated device/MIDI-FX parameter before it reaches the DSP, and
 * that the offline compile path replicates so a bounce matches what you monitor.
 *
 * ## The filter (state the math)
 *
 * Live `applyAutomation` runs, once per scheduler tick, a first-order IIR
 * one-pole low-pass on the target curve value:
 *
 *     y[n] = y[n-1] + α · (x[n] − y[n-1])          (equivalently
 *          = (1 − α) · y[n-1] + α · x[n])           α = {@link AUTOMATION_SLEW_ALPHA})
 *
 * seeded `y[0] = x[0]` (the first tick reads `prev ?? value`, so `smoothed =
 * value`). `x[n]` is the true curve value sampled at the tick grid; `y[n]` is
 * the value actually written to the parameter.
 *
 * **The tick grid is the transport scheduler grain, and that grain is settable.**
 * `applyAutomation` runs exactly one {@link slewStep} per scheduler tick, and
 * `startPlayheadScheduler` ticks every `transportStore.value.scheduleGrainMs`
 * (default 10 ms, i.e. 100 Hz). `Δt` is therefore *state*, not a constant, and
 * the offline replica must read the same state — see
 * {@link automationSlewTickSecondsForGrain}.
 *
 * At the shipping default: pole `(1 − α) = 0.6`; per-tick time constant
 * `τ = −Δt / ln(1 − α) = −0.01 / ln 0.6 ≈ 19.6 ms`; −3 dB corner
 * `≈ 1 / (2π τ) ≈ 8.1 Hz`. This is a genuine low-pass: fast automation moves are
 * rounded off and lag the target by ~τ.
 *
 * The offline path replicates it by sampling the compiled curve `x(t)` on the
 * same `Δt` grid and running the identical recurrence via {@link slewStep}. The
 * compiled events carry the true curve at ≤`Δt` resolution — the offline event
 * compiler tightens its curve pre-sampling interval to the slew tick for
 * exactly this reason — so resampling them on the `Δt` grid recovers the same
 * `x[n]` the live path sees.
 *
 * **The remaining gap is the tick grid itself, and it is not closable here.**
 * Offline assumes a rigid `n·Δt` grid. Live is not rigid: `startPlayheadScheduler`
 * drops a tick outright when async work — the Yeast Worker round-trip in
 * particular — outruns one grain, and the following tick advances by the real,
 * larger delta while still applying exactly **one** `slewStep`. Under that load
 * the monitor therefore applies *fewer* filter steps per unit real time than the
 * bounce does, and its ramp settles slower. The divergence is load-dependent,
 * grows as the grain gets finer, and cannot be fixed by threading a scalar tick
 * period through — closing it needs the render to replay the tick schedule the
 * live pass actually produced, which nothing records today.
 *
 * So: identical for a session that never drops a tick, which is the common case,
 * and a bounded approximation otherwise. Do not restate this as "sample-for-sample
 * identical" — it is not true under load.
 *
 * Gain/pan are deliberately **not** slewed here (nor live): they are backed by
 * real `AudioParam`s smoothed in-engine (`setTargetAtTime`) / scheduled a-rate,
 * so both live and offline bypass this filter for them.
 *
 * RT-safe: pure, allocation-free, no locks/IO. Safe to call per scheduler tick.
 */

/** IIR smoothing coefficient of the live device-param slew. */
export const AUTOMATION_SLEW_ALPHA = 0.4;

/**
 * How far the smoothed value must have moved before it is worth stating again.
 *
 * The live tick path skips a dispatch below it — the engine already holds that
 * value, within this tolerance — and the native producer skips a step for the
 * same reason, so the two cannot disagree about which moves of one glide are
 * worth a write. It lives beside the filter rather than beside either reader
 * because a second copy would be a second answer to the same question.
 */
export const AUTOMATION_SLEW_EPSILON = 5e-5;

/**
 * The grain the live scheduler falls back to when handed a non-positive one.
 *
 * Kept in step with the scheduler worker's `msg.interval > 0 ? msg.interval : 10`
 * guard, so a change there must not silently re-open the divergence.
 */
const SCHEDULER_FALLBACK_GRAIN_MS = 10;

/**
 * The tick cadence the slew runs at, in seconds, for a given transport scheduler
 * grain in milliseconds.
 *
 * There is deliberately no constant here. The live cadence is one
 * {@link slewStep} per scheduler tick and the scheduler ticks every
 * `transportStore.value.scheduleGrainMs`, so the only correct offline value is
 * whatever the live path is currently reading. A constant would be a second
 * source of truth that silently agrees only at the shipping default.
 *
 * A non-finite or non-positive grain cannot describe a tick cadence; the slew
 * treats a non-positive `tickSeconds` as "do not slew", which is the honest
 * answer for a grain that could not have driven a live tick either.
 */
export function automationSlewTickSecondsForGrain(scheduleGrainMs: number): number {
    if (!Number.isFinite(scheduleGrainMs) || scheduleGrainMs <= 0) {
        // Mirror the live worker rather than refusing. Its guard
        // `msg.interval > 0 ? msg.interval : 10` means a non-positive grain
        // still ticks live — at 10 ms — and still slews. Returning 0 here would
        // make the bounce hold a value the monitor glided, which is the same
        // class of divergence this function exists to close.
        return SCHEDULER_FALLBACK_GRAIN_MS / 1000;
    }
    return scheduleGrainMs / 1000;
}

/**
 * One step of the first-order slew: advance the smoothed value one tick toward
 * `target`. `y' = y + α·(target − y)`. Seed the first call with `previous ===
 * target` to hold (no glide from a stale value), matching the live seed.
 */
export function slewStep(previous: number, target: number, alpha: number = AUTOMATION_SLEW_ALPHA): number {
    return previous + (target - previous) * alpha;
}
