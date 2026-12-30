export type AudioEngineState = {
    isReady: boolean;
    sampleRate: number;
    state: AudioContextState;
    masterGain: number;
    currentTime: number;
    /**
     * `AudioContext.baseLatency` in seconds — "the number of seconds of
     * processing latency incurred by the `AudioContext` passing the audio from
     * the `AudioDestinationNode` to the audio subsystem" (Web Audio API §1.2.2).
     * The context's own segment of the output path, and only that segment.
     */
    baseLatency: number;
    /**
     * `AudioContext.outputLatency` in seconds — "the interval between the time
     * the UA requests the host system to play a buffer and the time at which the
     * first sample in the buffer is actually processed by the audio output
     * device" (Web Audio API §1.2.2). The *next* segment of the output path, not
     * an alternative measure of the same one, so the delay a user hears is
     * `baseLatency + outputLatency`. The spec calls this an estimation that "may
     * change while the context is running or the associated audio output device
     * changes", so read it per frame rather than caching it. `0` in fallback mode.
     */
    outputLatency: number;
};

/**
 * Liveness/error surface for the audio engine. Lets callers detect a poisoned
 * worklet load (so {@link AudioEngine.initialize} can be retried) and a failed
 * `AudioContext.resume()` (so a gesture handler can re-arm / warn the user)
 * instead of those failures being swallowed.
 */
/**
 * Runtime dropout tally (audit RT-10) — dropouts the engine itself *detected*
 * on the worklet side, not every glitch the user heard.
 *
 * Counted: render quanta where a device could not source audio and emitted
 * silence (today: Grand Boule ring-buffer starvation, excluding startup
 * pre-roll). Not counted: host/driver xruns, GC pauses, over-budget renders
 * that still produced samples, or starvation inside a third-party plugin host —
 * none of those are observable from `AudioWorkletGlobalScope`. Non-zero always
 * means a real problem; zero is not a clean bill of health. See
 * `engine/dropoutCounter.ts` for the full scope note.
 */
export type AudioEngineDropoutStats = {
    /** Render quanta that emitted silence because the device had no audio to play. */
    detectedUnderrunBlocks: number;
    /** Total frames of silence emitted by those quanta. */
    silentFrames: number;
    /** `currentFrame` at the most recent detected underrun; 0 when there has been none. */
    lastUnderrunAtFrame: number;
};

export type AudioEngineHealth = {
    /** True once every worklet module has loaded successfully. */
    workletReady: boolean;
    /** The error from the last failed `initialize()`, or `null` if the last attempt succeeded / none ran. */
    lastInitError: Error | null;
    /** The error from the last failed `resume()`, or `null` if the last attempt succeeded / none ran. */
    lastResumeError: Error | null;
    /** Detected-dropout tally read straight from the shared counters (audit RT-10). */
    dropouts: AudioEngineDropoutStats;
};

/**
 * Current-Chrome playback quality counters sampled from `AudioContext.playbackStats`.
 * Durations and latencies are seconds; Chrome refreshes the underlying counters at
 * most once per second while the context is running and the document is observable.
 * Underrun and total-duration fields are cumulative for the AudioContext lifetime;
 * measurement windows compare before/after snapshots. Latency fields cover the
 * window since `resetPlaybackLatencyStats()` was last called.
 */
export type AudioEnginePlaybackStats = {
    underrunDuration: number;
    underrunEvents: number;
    totalDuration: number;
    averageLatency: number;
    minimumLatency: number;
    maximumLatency: number;
};

export type AudioEngineDeviceReadinessDiagnostics = {
    /** Monotonic collector generation; advances whenever the live graph is reset. */
    generation: number;
    counts: {
        requested: number;
        nodeReady: number;
        graphReady: number;
        contentReady: number;
        playableReady: number;
        failed: number;
        cancelled: number;
    };
    timing: Record<
        'requestToNodeReadyMs' | 'requestToGraphReadyMs' | 'graphToContentReadyMs' | 'requestToPlayableReadyMs',
        { samples: number; totalMs: number; lastMs: number; maxMs: number; averageMs: number }
    >;
    devices: Array<{
        deviceId: string;
        deviceType: string;
        status: 'node-pending' | 'graph-pending' | 'content-pending' | 'ready' | 'failed';
        failureStage: 'node' | 'graph' | 'content' | 'runtime' | null;
        requestToNodeReadyMs: number | null;
        requestToGraphReadyMs: number | null;
        graphToContentReadyMs: number | null;
        requestToPlayableReadyMs: number | null;
        requestToFailureMs: number | null;
    }>;
};

export type AudioDeviceWaitResult = Readonly<{
    status: 'ready' | 'failed' | 'cancelled';
    devices: readonly Readonly<{
        deviceId: string;
        status: 'ready' | 'failed' | 'cancelled';
        stage: 'node' | 'graph' | 'content' | 'runtime' | null;
    }>[];
}>;

export type AudioProcessorLifecycleState = 'continue' | 'continueIfNotQuiet' | 'tail' | 'sleep';

export type AudioEngineDiagnostics = {
    context: {
        state: AudioContextState;
        sampleRate: number;
        baseLatency: number;
        outputLatency: number;
        latencyProfile: 'lowLatency' | 'highCapacity' | null;
        latencyHint: 'interactive' | 'playback' | null;
    };
    /** Null when the engine runs its fallback shim or the live context lacks playback statistics. */
    playback: AudioEnginePlaybackStats | null;
    graph: {
        trackStrips: number;
        busStrips: number;
        sends: number;
        sidechains: number;
        /** Fully loaded device instances; pending and failed placeholders are excluded. */
        deviceInstances: number;
        pendingDeviceInstances: number;
        failedDeviceInstances: number;
        deviceInstancesByType: Record<string, number>;
        /** AudioNodes owned by every device slot still present in the graph, including pending/failed placeholders. */
        deviceAudioNodes: number;
        /**
         * Resources reachable from each TrackNode's current device slot, partitioned by load state.
         * Factory-owned resources that have not reached `onLoaded` are intentionally excluded and
         * belong to the staged-readiness telemetry slice.
         */
        graphSlotResourcesByLoadState: Record<
            'ready' | 'pending' | 'failed',
            { audioNodes: number; audioWorkletProcessors: number; workers: number }
        >;
        /** AudioWorklet processor instances owned by devices; meter worklets are reported separately. */
        deviceAudioWorkletProcessors: number;
        deviceAudioWorkletProcessorsByType: Record<string, number>;
        stripMeterWorklets: number;
        masterMeterWorklets: number;
        /** Track-device, adjustment-layer, strip-meter, and master-meter processors. */
        graphAudioWorkletProcessors: number;
        /** Dedicated Workers owned by current graph device slots; excludes transient recording/export workers. */
        workerInstances: number;
        workerInstancesByType: Record<string, number>;
        adjustmentLayerBuses: number;
        adjustmentLayerBusesByEffectType: Record<string, number>;
        adjustmentLayerAudioNodes: number;
        adjustmentLayerAudioWorkletProcessors: number;
    };
    runtime: {
        trackedAudioScheduledSources: number;
        /** Device processors are unmanaged until the lifecycle protocol lands in Wave 1. */
        processorLifecycle: {
            unmanaged: number;
            continue: number;
            continueIfNotQuiet: number;
            tail: number;
            sleep: number;
        };
    };
};
