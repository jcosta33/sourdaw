/**
 * Total wall-clock floor for the **unsegmented fallback only**.
 *
 * A render short enough to place no checkpoint, or on a context that refuses
 * `suspend`, has no progress signal at all, so a total-elapsed budget is the
 * only backstop available to it. The segmented path measures progress instead —
 * see {@link NO_PROGRESS_TIMEOUT_MS}.
 */
export const MIN_RENDER_TIMEOUT_MS = 60_000;

/** Timeout multiplier for the unsegmented fallback: wall-clock seconds per second of audio. */
export const RENDER_TIMEOUT_MULTIPLIER = 10;

/**
 * How long a segmented render may make **no forward progress** before it is
 * abandoned.
 *
 * A total-elapsed budget aborted working renders and could not abort the case
 * that matters: `OfflineAudioContext` has no abort API (`startRendering()`,
 * `suspend()` and `resume()` are the whole surface), so a racing timer only
 * rejected a promise while the work continued. `Date.now()` is not monotonic
 * either.
 *
 * Derived from a measured worst quantum at an upper bound of 1.9 ms, against a
 * 2.667 ms budget. One {@link RENDER_SEGMENT_SECONDS} at 48 kHz is 375 quanta,
 * so a segment of worst-case quanta costs ~713 ms; 10 s is that figure × 14,
 * covering a slower machine, an offline render competing with the UI, and a
 * heavier project. The threshold distinguishes *wedged* from *slow* and is
 * deliberately generous.
 *
 * The figure is per segment at the reference rate: a segment holds
 * `sampleRate / 128 × segmentSeconds` quanta, so a higher rate — 96 kHz is
 * offered by export — has proportionally more. `renderInSegments` scales by
 * {@link NO_PROGRESS_REFERENCE_SAMPLE_RATE} and {@link RENDER_SEGMENT_SECONDS}
 * at the call site.
 *
 * This is a derivation from a per-quantum measurement, not a directly measured
 * per-segment wall clock; re-derive it against a measured segment time when a
 * browser render can provide one.
 */
export const NO_PROGRESS_TIMEOUT_MS = 10_000;

/**
 * The sample rate {@link NO_PROGRESS_TIMEOUT_MS} is stated at.
 *
 * This is the rate at which the 375 quanta per second — and therefore the 713 ms
 * segment figure the budget is fourteen times — actually hold. It is a property
 * of the measurement, not a project or device setting, so it does not move with
 * the audio context.
 */
export const NO_PROGRESS_REFERENCE_SAMPLE_RATE = 48_000;

/**
 * How often the no-progress watchdog looks.
 *
 * It cannot be checked at checkpoint arrival: a wedged render produces no
 * checkpoint, so a check that only runs when one arrives never runs at all in
 * exactly the case it exists for. The watchdog is an independent timer.
 *
 * It is also the *unit* the budget is spent in, not merely how often it is
 * sampled: the watchdog counts consecutive polls that saw no progress rather
 * than reading a wall-clock delta, so a starved or frozen event loop delivers
 * fewer ticks and can only ever delay the abort, never manufacture one.
 */
export const NO_PROGRESS_POLL_MS = 1_000;

/**
 * How long a musician's export waits for a preempted agent render, a measurement or a section render,
 * to release the render lock before it fails.
 *
 * A stopped segmented render ends at its next checkpoint, one {@link RENDER_SEGMENT_SECONDS} of
 * audio away, or when its own watchdog abandons it after {@link NO_PROGRESS_TIMEOUT_MS} without a
 * checkpoint, whichever is first. At 48 kHz, the reference rate that budget is stated at, 10 s plus
 * one {@link NO_PROGRESS_POLL_MS} poll is the longest a render that honours its stop takes to
 * settle; a section render at a higher rate has a proportionally longer watchdog, but a render that
 * is progressing still stops at its next checkpoint, well inside this bound. The extra 4 s covers
 * the teardown that follows the stop (backend disposal, the scope closing) so a render that is
 * merely slow to unwind is not mistaken for a stuck one. A render still holding the lock past this
 * is stuck, and the musician is told so rather than left watching an export that never starts.
 */
export const RENDER_RELEASE_TIMEOUT_MS = NO_PROGRESS_TIMEOUT_MS + NO_PROGRESS_POLL_MS + 4_000;

export const YIELD_EVERY_N_NOTES = 200;

/** Web Audio render quantum. `suspend()` only accepts times on this frame grid. */
export const RENDER_QUANTUM_FRAMES = 128;

/**
 * Render-time distance between offline cancel/progress checkpoints.
 *
 * Each checkpoint costs one suspend/resume round trip through the main thread,
 * so this trades abort latency against render throughput: one second of audio
 * keeps cancel responsive on long exports while leaving the per-segment
 * overhead negligible next to the work of rendering that second.
 */
export const RENDER_SEGMENT_SECONDS = 1;

/**
 * Automation lanes that drive a track's own fader and panner rather than a
 * device parameter.
 *
 * The lane set is defined once so every consumer shares it; re-exported here
 * for this subtree's importers.
 */
export { MIXER_AUTOMATION_PARAMETER_IDS } from '#/utils/mixerAutomation';
