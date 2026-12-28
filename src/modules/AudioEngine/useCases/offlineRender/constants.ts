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
 * ── Why this replaced a total-elapsed budget ──────────────────────────────
 *
 * The old rule was `Date.now() - startedAt >= timeoutMs`, enforced at every
 * checkpoint *and* again by a `setTimeout` racing the render promise. Three
 * things were wrong with it. It aborted renders that were working — a long
 * project on a slow machine passes a total budget while producing a checkpoint
 * every second. It could not abort the one case that matters, because
 * `OfflineAudioContext` has no abort API (`startRendering()`, `suspend()` and
 * `resume()` are the whole surface), so the racing timer only rejected a promise
 * while the work continued. And `Date.now()` is not monotonic, so a system clock
 * adjustment mid-render changed the verdict.
 *
 * ── Where the number comes from ───────────────────────────────────────────
 *
 * **Derived from the Phase-1 cost table, not invented.**
 * `crates/daw-dsp/benches/quantum-cost-table.md` (commit
 * `98b99045b86eb1f07cfcc7bd52e84759ff5392d2`, Apple M4 Pro `Mac16,11`, 8P+4E,
 * 24 GB, macOS 26.6, headless Chrome 150, 1-minute load average 5 on 12 logical
 * cores) reports the reference project's **worst quantum at an upper bound of
 * 1.9 ms**, against a 2.667 ms budget.
 *
 * One segment is {@link RENDER_SEGMENT_SECONDS} = 1 s of audio = 48 000 / 128 =
 * 375 quanta at 48 kHz. A segment in which *every* quantum is the worst observed
 * one therefore costs 375 × 1.9 ms ≈ **713 ms**. That is already pessimistic:
 * the worst quantum is a duty spike (Bacteria's Smudge tick, every fourth
 * quantum) and is not sustained across a whole segment.
 *
 * 10 s is that figure × 14. The factor covers a machine several times slower
 * than the one measured, an offline render competing with the UI on the main
 * thread rather than owning an audio thread, and a project heavier than the
 * reference. The threshold's job is to distinguish *wedged* from *slow*, so it
 * is deliberately generous: aborting work that is progressing is the failure
 * mode this constant exists to remove.
 *
 * **This figure is per segment, at the reference rate.** Both terms of "375
 * quanta" are variables: a segment holds `sampleRate / 128 × segmentSeconds`
 * quanta, so 96 kHz — which export offers, see `ExportDialog`'s rate list —
 * puts 750 in a 1 s segment and doubles its pessimistic cost, leaving ~7× rather
 * than 14× against a fixed 10 s. `renderInSegments` therefore scales this value
 * by {@link NO_PROGRESS_REFERENCE_SAMPLE_RATE} and
 * {@link RENDER_SEGMENT_SECONDS} at the call site rather than reading it raw.
 *
 * **State the limit.** This is a derivation from a landed per-quantum
 * measurement, not a directly measured per-segment wall clock. Taking that
 * measurement needs a real browser render of the reference project — the same
 * harness AC-0 calls for, which this phase did not land. Re-derive it against a
 * measured segment time when that harness exists.
 */
export const NO_PROGRESS_TIMEOUT_MS = 10_000;

/**
 * The sample rate {@link NO_PROGRESS_TIMEOUT_MS} is stated at.
 *
 * The cost table was taken at 48 kHz, so this is the rate at which its 375
 * quanta per second — and therefore the 713 ms segment figure the budget is
 * fourteen times — actually hold. It is a property of the measurement, not a
 * project or device setting, so it does not move with the audio context.
 */
export const NO_PROGRESS_REFERENCE_SAMPLE_RATE = 48_000;

/**
 * How often the no-progress watchdog looks.
 *
 * It cannot be checked at checkpoint arrival, which is the trap the first draft
 * of this fell into: a wedged render produces no checkpoint, so a check that
 * only runs when one arrives never runs at all in exactly the case it exists
 * for. The watchdog is an independent timer.
 *
 * It is also the *unit* the budget is spent in, not merely how often it is
 * sampled: the watchdog counts consecutive polls that saw no progress rather
 * than reading a wall-clock delta, so a starved or frozen event loop delivers
 * fewer ticks and can only ever delay the abort, never manufacture one.
 */
export const NO_PROGRESS_POLL_MS = 1_000;

/**
 * How long a musician's export waits for a preempted agent render, a measurement or a section render,
 * to release the render lock before it fails (#4768, #5036).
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

/**
 * The most frames one single-reply native render accepts, and the section size
 * its streaming render carries — the native constants, re-exported here for the
 * offline render use cases that still name them. The shipped backend uses the
 * one-shot command only for a no-printed-head render within one section; every
 * longer or head-printing programme streams and is never refused for length.
 */
export {
    NATIVE_OFFLINE_RENDER_MAX_FRAMES,
    NATIVE_OFFLINE_SECTION_FRAMES,
} from '../../repositories/nativeGraph/nativeOfflineRenderFrames';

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
 * The lane set lives in `#/utils/mixerAutomation` so every consumer shares one
 * definition; re-exported here for this subtree's existing importers.
 */
export { MIXER_AUTOMATION_PARAMETER_IDS } from '#/utils/mixerAutomation';
