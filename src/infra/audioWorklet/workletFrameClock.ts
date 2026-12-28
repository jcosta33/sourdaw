/** Web Audio's render quantum: the frames one `process()` call renders. */
export const WORKLET_RENDER_QUANTUM_FRAMES = 128;

/**
 * The frame clock every AudioWorklet processor reads instead of the global `currentFrame`.
 *
 * Chrome refreshes `AudioWorkletGlobalScope.currentFrame` after each render quantum only when the
 * render thread wins a try-lock on the graph (`BaseAudioContext::UpdateWorkletGlobalScopeOnRenderingThread`,
 * chromium `third_party/blink/renderer/modules/webaudio/base_audio_context.cc`), for realtime and
 * offline contexts alike. While the main thread holds the graph lock (connect, disconnect, node
 * creation) the refresh is skipped, and the next `process()` call sees the previous quantum's
 * `currentFrame` again.
 *
 * An unchanged `currentFrame` across two calls of one processor is that fault and nothing else: a
 * processor is called once per quantum, so its frame must move. The clock dates such a call one
 * quantum after the previous call and counts it. Any other value is trusted as observed, a forward
 * jump (a node that was not pulled for a while) and a regression included, so a real discontinuity
 * still reaches the processor's own checks.
 *
 * Known limit: a processor's first call, or its first call after a stretch in which it was not
 * pulled, cannot be told stale from `currentFrame` alone, so it is taken as observed.
 *
 * Frames are plain numbers: a long-running context passes 2^32 frames.
 *
 * Real-time safe: the record is created once with its processor and `advanceWorkletFrameClock`
 * allocates nothing.
 */
export type WorkletFrameClock = {
    /** First frame of the quantum the latest `process()` call renders, corrected. */
    frame: number;
    /** The `currentFrame` the latest call observed. */
    observedFrame: number;
    /** Frames the latest call renders. */
    quantumFrames: number;
    /** Whether the latest call's `currentFrame` was a stale repeat the clock corrected. */
    corrected: boolean;
    /** Stale quanta corrected since the clock was created. */
    correctedQuanta: number;
    started: boolean;
};

export function createWorkletFrameClock(): WorkletFrameClock {
    return { frame: 0, observedFrame: 0, quantumFrames: 0, corrected: false, correctedQuanta: 0, started: false };
}

/** Advance the clock once at the top of every `process()` call; returns the quantum's first frame. */
export function advanceWorkletFrameClock(
    clock: WorkletFrameClock,
    observedFrame: number,
    quantumFrames: number
): number {
    const stale = clock.started && observedFrame === clock.observedFrame;
    clock.frame = stale ? clock.frame + clock.quantumFrames : observedFrame;
    clock.observedFrame = observedFrame;
    clock.quantumFrames = quantumFrames;
    clock.corrected = stale;
    if (stale) {
        clock.correctedQuanta++;
    }
    clock.started = true;
    return clock.frame;
}

/**
 * The first frame of the next quantum, for a port message handler running between `process()`
 * calls. `currentFrame` there names the next quantum unless its refresh was skipped, in which case it
 * still names the latest call's own quantum; it is never ahead of the truth.
 */
export function nextWorkletFrame(clock: WorkletFrameClock, observedFrame: number): number {
    if (!clock.started) {
        return observedFrame;
    }
    return Math.max(observedFrame, clock.frame + clock.quantumFrames);
}
