import type { GrandBouleNativeTiming } from './desktopGrandBouleNativeTiming.ts';
import type { PlayheadWaitEvidence } from './desktopGrandBoulePlayheadWait.ts';
import type { UpstreamAudioTrace } from './desktopGrandBouleUpstreamTrace.ts';

const REFERENCE_HZ = 220;
const REFERENCE_PHASE_STEP_LIMIT = 0.25;
const PREVIEW_HZ = 261.625565;
const RELEASE_RATIO_LIMIT = 0.35;
const POST_ACTION_FRAMES = 98304;

type FrameSpan = { firstFrame: number; endFrame: number };
type RawSignalWindow = FrameSpan & { sampleRate: number; values: number[] };
type PreviewWindow = FrameSpan & { frames: number; preview: number };
type PreviewCoverage = { sampleRate: number; windows: PreviewWindow[] };
type ReferencePhaseWindow = FrameSpan & {
    amplitude: number;
    /** Radians in a sine basis anchored to late.firstFrame; interpret with amplitude. */
    phaseRadians: number;
    /** Hann-weighted RMS remaining after fitting the reference. */
    residualRms: number;
};
type ReferencePhase = { sampleRate: number; windows: ReferencePhaseWindow[] };

export type SignalWindow = {
    firstFrame: number;
    endFrame: number;
    sampleRate: number;
    frames: number;
    rms: number;
    sentinel: number;
    preview: number;
    /** Minimum Hann-windowed A3 magnitude over contiguous 8192-frame blocks. */
    minimumSentinel: number;
};
export type AuditionTrial = {
    kind: 'held' | 'release' | 'close';
    pressFrame: number;
    scheduled: SignalWindow;
    positive: SignalWindow;
    late: SignalWindow;
    early: PreviewWindow | null;
    coverage: PreviewCoverage | null;
    referencePhase?: ReferencePhase | null;
    actionFrame: number;
    nativeCarrier: boolean;
    advancing: boolean;
};
export type AuditionOperationFailure = {
    trial: AuditionTrial['kind'] | null;
    operation:
        | 'stop'
        | 'reset-playhead'
        | 'read-quiet'
        | 'check-quiet'
        | 'recheck-editor'
        | 'track-identity'
        | 'play'
        | 'acknowledge-play'
        | 'advance-playhead'
        | 'read-scheduled-a3'
        | 'check-scheduled-a3'
        | 'piano-hit-target'
        | 'pointer-down'
        | 'read-press-frame'
        | 'preview-status'
        | 'read-carrier'
        | 'focus-close'
        | 'read-positive'
        | 'read-playhead'
        | 'release-preview'
        | 'close-editor'
        | 'read-action-frame'
        | 'read-late'
        | 'pointer-cleanup'
        | 'final-stop'
        | 'final-card';
    error: 'playwright-timeout' | 'assertion' | 'capture-read' | 'unexpected';
    signal: { measured: number; threshold: number } | null;
    playheadWait?: PlayheadWaitEvidence;
    restartClock?:
        'advancing' | 'playing-motion-unobserved' | 'transport-stopped' | 'engine-not-rendering' | 'unavailable';
};
export const MAX_RECEIVER_TRACE_EVENTS = 200_000;
export type AuditionReceiverIntegrity = {
    status: 'complete' | 'unavailable' | 'incomplete' | 'data-loss';
    reason:
        | 'browser-unavailable'
        | 'attach-failed'
        | 'attach-timeout'
        | 'start-failed'
        | 'start-timeout'
        | 'marker-evaluation-failed'
        | 'marker-evaluation-timeout'
        | 'duration-expired'
        | 'end-failed'
        | 'end-timeout'
        | 'flush-timeout'
        | 'premature-completion'
        | 'malformed-completion'
        | 'reported-data-loss'
        | 'malformed-events'
        | 'event-limit'
        | 'process-limit'
        | 'buffer-full'
        | 'detach-failed'
        | 'detach-timeout'
        | 'marker-missing'
        | 'marker-invalid'
        | 'upstream-events-invalid'
        | 'capture-callbacks-missing'
        | 'receiver-callbacks-missing'
        | null;
    events: number;
    peakBufferUsage: number;
    onData: number;
    provideInput: number;
    fifoFull: number;
    underruns: number;
    upstream?: UpstreamAudioTrace;
    /** Observer monotonic timestamps for a non-complete attached trace. Null means unobserved. */
    protocolTiming?: {
        endRequestedNodeMs: number | null;
        endAcknowledgedNodeMs: number | null;
        lastDataBatchNodeMs: number | null;
        tracingCompleteNodeMs: number | null;
        detachRequestedNodeMs: number | null;
        detachAcknowledgedNodeMs: number | null;
    };
};
type ArmReceiverIntegrity = AuditionReceiverIntegrity & { kind: AuditionTrial['kind'] };

export type AuditionObservations = {
    input: string | null;
    output: string | null;
    trackId: string | null;
    referenceTrackId: string | null;
    deviceId: string | null;
    quiet: SignalWindow | null;
    trials: AuditionTrial[];
    operationFailure: AuditionOperationFailure | null;
    nativeTiming?: GrandBouleNativeTiming[];
    receiverIntegrity: ArmReceiverIntegrity[];
    unavailable: string | null;
    appQuit: boolean;
};

export class CaptureReadError extends Error {}

export function freshAuditionObservations(): AuditionObservations {
    return {
        input: null,
        output: null,
        trackId: null,
        referenceTrackId: null,
        deviceId: null,
        quiet: null,
        trials: [],
        operationFailure: null,
        receiverIntegrity: [],
        unavailable: null,
        appQuit: false,
    };
}
export function validWindow(w: SignalWindow): boolean {
    return (
        Number.isSafeInteger(w.firstFrame) &&
        w.firstFrame >= 0 &&
        Number.isSafeInteger(w.endFrame) &&
        w.endFrame - w.firstFrame === w.frames &&
        (w.frames === 32768 || w.frames === POST_ACTION_FRAMES) &&
        validSampleRate(w.sampleRate) &&
        [w.rms, w.sentinel, w.preview, w.minimumSentinel].every((v) => Number.isFinite(v) && v >= 0 && v <= 2)
    );
}
function validSampleRate(sampleRate: number): boolean {
    return Number.isFinite(sampleRate) && sampleRate >= 32000 && sampleRate <= 192000;
}

/**
 * PCM covers packaged output on the capture clock, with 8192-frame sentinel checks.
 * The global native carrier does not attribute an individual voice or the product callback edge.
 * Each arm starts 4096 capture frames after pointer-down, then observes the same positive
 * and post-action frame ages. Measure early C4 from 100 to 200 ms after the trusted action,
 * and late C4 in the final 32768 frames. Overlapping 200 ms windows cover the
 * post-action span at matched note ages between those checks.
 */
export function auditionFailure(observations: AuditionObservations) {
    if (observations.unavailable) {
        return 'capture-unavailable';
    }
    if (
        observations.input !== 'BlackHole 2ch' ||
        observations.output !== 'BlackHole 2ch' ||
        !distinctAuditionTracks(observations) ||
        !observations.deviceId ||
        !observations.appQuit
    ) {
        return 'audition-incomplete';
    }
    const q = observations.quiet;
    if (!q || !validWindow(q) || q.rms > 0.0001) {
        return 'quiet-baseline-invalid';
    }
    if (observations.trials.length !== 3 || observations.trials.map((t) => t.kind).join(',') !== 'held,release,close') {
        return 'audition-incomplete';
    }
    const floor = Math.max(0.00001, q.rms * 10, q.sentinel * 10, q.preview * 10);
    for (const t of observations.trials) {
        if (!trialClockValid(t, q.sampleRate)) {
            return 'clock-or-playback-invalid';
        }
        if (!trialSignalValid(t, floor)) {
            return 'positive-or-sentinel-lost';
        }
        if (!referenceContinuityValid(t, floor)) {
            return 'reference-continuity-invalid';
        }
    }
    if (!receiverIntegrityValid(observations.receiverIntegrity, observations.trials)) {
        return 'receiver-integrity-invalid';
    }
    return previewReleaseFailure(observations.trials, floor);
}

function validTraceCount(count: number, maximum: number): boolean {
    return Number.isSafeInteger(count) && count > 0 && count <= maximum;
}

function validRendererClock(
    clock: UpstreamAudioTrace['rendererClock'] | undefined
): clock is NonNullable<UpstreamAudioTrace['rendererClock']> {
    return (
        !!clock &&
        Number.isSafeInteger(clock.pid) &&
        clock.pid > 0 &&
        Number.isSafeInteger(clock.tid) &&
        clock.tid > 0 &&
        Number.isSafeInteger(clock.rendererMs) &&
        clock.rendererMs >= 0 &&
        Number.isFinite(clock.traceUs) &&
        clock.traceUs >= 0
    );
}

function completeReceiverClock(integrity: ArmReceiverIntegrity, trial: AuditionTrial) {
    const { upstream, events, peakBufferUsage } = integrity;
    const clock = upstream?.rendererClock;
    const complete =
        integrity.kind === trial.kind &&
        integrity.status === 'complete' &&
        integrity.reason === null &&
        upstream?.status === 'complete' &&
        validTraceCount(events, MAX_RECEIVER_TRACE_EVENTS) &&
        Number.isFinite(peakBufferUsage) &&
        peakBufferUsage >= 0 &&
        peakBufferUsage < 1 &&
        validTraceCount(upstream.captureCallbacks, events) &&
        validTraceCount(integrity.onData, events) &&
        validTraceCount(integrity.provideInput, events) &&
        integrity.fifoFull === 0 &&
        integrity.underruns === 0 &&
        validRendererClock(clock);
    return complete ? clock : null;
}

function receiverIntegrityValid(
    integrity: AuditionObservations['receiverIntegrity'],
    trials: AuditionTrial[]
): boolean {
    if (!Array.isArray(integrity) || integrity.length !== trials.length) {
        return false;
    }
    let previous: NonNullable<UpstreamAudioTrace['rendererClock']> | null = null;
    for (const [index, trial] of trials.entries()) {
        const arm = integrity[index];
        const clock = arm ? completeReceiverClock(arm, trial) : null;
        if (
            !clock ||
            (previous &&
                (clock.pid !== previous.pid ||
                    clock.tid !== previous.tid ||
                    clock.rendererMs <= previous.rendererMs ||
                    clock.traceUs <= previous.traceUs))
        ) {
            return false;
        }
        previous = clock;
    }
    return true;
}

function previewReleaseFailure(trials: AuditionTrial[], floor: number) {
    const [control, ...actions] = trials;
    if (!control || !releaseWindowsValid(control)) {
        return 'clock-or-playback-invalid';
    }
    const heldLateRatio = control.late.preview / control.positive.preview;
    // Undamped C4 retained 6.9–7.6% across this fixed-age window in real captures and DSP replay.
    if (control.late.preview < floor || heldLateRatio < 0.05 || control.early.preview < floor) {
        return 'held-control-decayed';
    }
    const heldEarlyRatio = control.early.preview / control.positive.preview;
    for (const trial of actions) {
        if (!releaseWindowsValid(trial)) {
            return 'clock-or-playback-invalid';
        }
        if (
            trial.early.preview > trial.positive.preview * heldEarlyRatio * RELEASE_RATIO_LIMIT ||
            trial.late.preview > trial.positive.preview * heldLateRatio * RELEASE_RATIO_LIMIT ||
            coverageExceedsHeldLimit(control, trial)
        ) {
            return 'preview-did-not-release';
        }
    }
    return null;
}

function earlyFrameRange(actionFrame: number, sampleRate: number) {
    return {
        firstFrame: actionFrame + Math.floor(sampleRate * 0.1),
        endFrame: actionFrame + Math.floor(sampleRate * 0.2),
    };
}

type TrialWithReleaseWindows = AuditionTrial & { early: PreviewWindow; coverage: PreviewCoverage };

function previewWindowValid(window: PreviewWindow | undefined, span: FrameSpan): boolean {
    const { firstFrame, endFrame } = span;
    if (!window) {
        return false;
    }
    return (
        window.firstFrame === firstFrame &&
        window.endFrame === endFrame &&
        window.frames === endFrame - firstFrame &&
        Number.isFinite(window.preview) &&
        window.preview >= 0 &&
        window.preview <= 2
    );
}

function releaseWindowsValid(trial: AuditionTrial): trial is TrialWithReleaseWindows {
    const { late, early, actionFrame, coverage } = trial;
    if (!early || !coverage || coverage.sampleRate !== late.sampleRate || !Array.isArray(coverage.windows)) {
        return false;
    }
    const span = earlyFrameRange(actionFrame, late.sampleRate);
    if (!previewWindowValid(early, span) || span.firstFrame < late.firstFrame || span.endFrame > late.endFrame) {
        return false;
    }
    const spans = coverageSpans(late);
    return (
        coverage.windows.length === spans.length &&
        spans.every((expected, index) => previewWindowValid(coverage.windows[index], expected))
    );
}

function coverageExceedsHeldLimit(control: TrialWithReleaseWindows, trial: TrialWithReleaseWindows): boolean {
    const scale = (trial.positive.preview / control.positive.preview) * RELEASE_RATIO_LIMIT;
    return trial.coverage.windows.some(
        (window, index) =>
            window.firstFrame >= trial.early.firstFrame &&
            window.preview > control.coverage.windows[index]!.preview * scale
    );
}

function coverageSpans({ firstFrame, endFrame, sampleRate }: FrameSpan & { sampleRate: number }): FrameSpan[] {
    const width = Math.floor(sampleRate * 0.2);
    const step = Math.floor(sampleRate * 0.1);
    const finalStart = endFrame - width;
    const spans: FrameSpan[] = [];
    for (let start = firstFrame; start < finalStart; start += step) {
        spans.push({ firstFrame: start, endFrame: start + width });
    }
    spans.push({ firstFrame: finalStart, endFrame });
    return spans;
}

function distinctAuditionTracks({ trackId, referenceTrackId }: AuditionObservations): boolean {
    return Boolean(trackId && referenceTrackId && trackId !== referenceTrackId);
}

function trialSignalValid(trial: AuditionTrial, floor: number): boolean {
    return (
        trial.scheduled.sentinel >= floor &&
        trial.positive.preview >= Math.max(floor, trial.scheduled.preview * 10) &&
        trial.positive.sentinel >= floor &&
        trial.late.minimumSentinel >= Math.max(floor, trial.positive.sentinel * 0.1)
    );
}

function referenceContinuityValid({ late, scheduled, referencePhase }: AuditionTrial, floor: number): boolean {
    if (!referencePhase || referencePhase.sampleRate !== late.sampleRate || !Array.isArray(referencePhase.windows)) {
        return false;
    }
    const spans = referencePhaseSpans(late);
    if (referencePhase.windows.length !== spans.length) {
        return false;
    }
    const minimumAmplitude = Math.max(floor, scheduled.sentinel * 0.5);
    let previousPhase: number | null = null;
    for (const [index, span] of spans.entries()) {
        const window = referencePhase.windows[index];
        if (
            !window ||
            window.firstFrame !== span.firstFrame ||
            window.endFrame !== span.endFrame ||
            !Number.isFinite(window.amplitude) ||
            window.amplitude < minimumAmplitude ||
            window.amplitude > 2 ||
            !Number.isFinite(window.phaseRadians) ||
            Math.abs(window.phaseRadians) > Math.PI ||
            !Number.isFinite(window.residualRms) ||
            window.residualRms < 0 ||
            window.residualRms > 2
        ) {
            return false;
        }
        if (previousPhase !== null) {
            const step = window.phaseRadians - previousPhase;
            const wrappedStep = Math.atan2(Math.sin(step), Math.cos(step));
            // Release grading needs a coherent reference even when the capture clock hid a FIFO loss.
            if (Math.abs(wrappedStep) > REFERENCE_PHASE_STEP_LIMIT) {
                return false;
            }
        }
        previousPhase = window.phaseRadians;
    }
    return true;
}

function trialClockValid(trial: AuditionTrial, sampleRate: number): boolean {
    const { positive, late, scheduled, pressFrame, actionFrame } = trial;
    const windowsValid = [positive, late, scheduled].every(
        (window) => validWindow(window) && window.sampleRate === sampleRate
    );
    const pressValid =
        Number.isSafeInteger(pressFrame) &&
        pressFrame >= 0 &&
        positive.firstFrame === pressFrame + 4096 &&
        scheduled.endFrame <= pressFrame &&
        scheduled.frames === 32768;
    const actionValid =
        Number.isSafeInteger(actionFrame) &&
        actionFrame >= positive.endFrame &&
        actionFrame <= positive.endFrame + sampleRate * 0.2;
    return (
        windowsValid &&
        pressValid &&
        actionValid &&
        late.firstFrame === positive.endFrame &&
        positive.frames === 32768 &&
        late.frames === POST_ACTION_FRAMES &&
        trial.nativeCarrier &&
        trial.advancing
    );
}

function magnitude(samples: number[], hz: number, sampleRate: number): number {
    let strongest = 0;
    for (const shift of [-1, 0, 1]) {
        let real = 0,
            imag = 0,
            weight = 0;
        for (let i = 0; i < samples.length; i++) {
            const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (samples.length - 1));
            const phase = (2 * Math.PI * hz * (1 + shift * 0.005) * i) / sampleRate;
            real += samples[i]! * w * Math.cos(phase);
            imag += samples[i]! * w * Math.sin(phase);
            weight += w;
        }
        strongest = Math.max(strongest, (2 * Math.hypot(real, imag)) / weight);
    }
    return strongest;
}

function measurePreviewWindow(raw: RawSignalWindow, { firstFrame, endFrame }: FrameSpan): PreviewWindow | null {
    if (
        !Number.isSafeInteger(firstFrame) ||
        !Number.isSafeInteger(endFrame) ||
        firstFrame < raw.firstFrame ||
        endFrame > raw.endFrame ||
        endFrame - firstFrame < 3
    ) {
        return null;
    }
    const offset = firstFrame - raw.firstFrame;
    const values = raw.values.slice(offset, endFrame - raw.firstFrame);
    if (values.length !== endFrame - firstFrame) {
        return null;
    }
    const reference = fitReferencePhase(raw, { firstFrame, endFrame });
    if (!reference) {
        return null;
    }
    // The 220 Hz carrier can leak into the short Hann windows even at a deep C4 null.
    const radiansPerFrame = (2 * Math.PI * REFERENCE_HZ) / raw.sampleRate;
    const residual = values.map(
        (sample, index) =>
            sample - reference.amplitude * Math.sin(radiansPerFrame * (offset + index) + reference.phaseRadians)
    );
    return { firstFrame, endFrame, frames: values.length, preview: magnitude(residual, PREVIEW_HZ, raw.sampleRate) };
}

export function measureEarlyPreview(raw: RawSignalWindow, actionFrame: number): PreviewWindow | null {
    return measurePreviewWindow(raw, earlyFrameRange(actionFrame, raw.sampleRate));
}

function hasExactLateFrames(raw: RawSignalWindow): boolean {
    return (
        validSampleRate(raw.sampleRate) &&
        Number.isSafeInteger(raw.firstFrame) &&
        raw.firstFrame >= 0 &&
        Number.isSafeInteger(raw.endFrame) &&
        raw.endFrame - raw.firstFrame === POST_ACTION_FRAMES &&
        raw.values.length === POST_ACTION_FRAMES
    );
}

export function measurePreviewCoverage(raw: RawSignalWindow): PreviewCoverage | null {
    if (!hasExactLateFrames(raw)) {
        return null;
    }
    const windows: PreviewWindow[] = [];
    for (const span of coverageSpans(raw)) {
        const window = measurePreviewWindow(raw, span);
        if (!window) {
            return null;
        }
        windows.push(window);
    }
    return { sampleRate: raw.sampleRate, windows };
}

function referencePhaseSpans({ firstFrame, endFrame, sampleRate }: FrameSpan & { sampleRate: number }): FrameSpan[] {
    const width = Math.floor(sampleRate * 0.05);
    const lastStart = endFrame - width;
    const windows: FrameSpan[] = [];
    for (let start = firstFrame; start < lastStart; start += width) {
        windows.push({ firstFrame: start, endFrame: start + width });
    }
    windows.push({ firstFrame: lastStart, endFrame });
    return windows;
}

function fitReferencePhase(raw: RawSignalWindow, span: FrameSpan): ReferencePhaseWindow | null {
    const offset = span.firstFrame - raw.firstFrame;
    const width = span.endFrame - span.firstFrame;
    const radiansPerFrame = (2 * Math.PI * REFERENCE_HZ) / raw.sampleRate;
    let sineSquared = 0;
    let cosineSquared = 0;
    let sineCosine = 0;
    let signalSine = 0;
    let signalCosine = 0;
    let signalSquared = 0;
    let totalWeight = 0;
    for (let i = 0; i < width; i++) {
        const sample = raw.values[offset + i]!;
        if (!Number.isFinite(sample)) {
            return null;
        }
        const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (width - 1));
        const phase = radiansPerFrame * (offset + i);
        const sine = Math.sin(phase);
        const cosine = Math.cos(phase);
        sineSquared += weight * sine * sine;
        cosineSquared += weight * cosine * cosine;
        sineCosine += weight * sine * cosine;
        signalSine += weight * sample * sine;
        signalCosine += weight * sample * cosine;
        signalSquared += weight * sample * sample;
        totalWeight += weight;
    }
    if (!Number.isFinite(signalSquared)) {
        return null;
    }
    // Solve both weighted quadratures together so rounded frame spans need not contain whole cycles.
    const determinant = sineSquared * cosineSquared - sineCosine * sineCosine;
    const sine = (signalSine * cosineSquared - signalCosine * sineCosine) / determinant;
    const cosine = (signalCosine * sineSquared - signalSine * sineCosine) / determinant;
    const residualSquared = (signalSquared - sine * signalSine - cosine * signalCosine) / totalWeight;
    return {
        ...span,
        amplitude: Math.hypot(sine, cosine),
        phaseRadians: Math.atan2(cosine, sine),
        residualRms: Math.sqrt(Math.max(0, residualSquared)),
    };
}

/** Adjacent 50 ms reference fits, with a full-width final fit pinned to the interval end. */
export function measureReferencePhase(raw: RawSignalWindow): ReferencePhase | null {
    if (!hasExactLateFrames(raw)) {
        return null;
    }
    const windows: ReferencePhaseWindow[] = [];
    for (const span of referencePhaseSpans(raw)) {
        const window = fitReferencePhase(raw, span);
        if (!window) {
            return null;
        }
        windows.push(window);
    }
    return { sampleRate: raw.sampleRate, windows };
}

export function measureSignalWindow(raw: RawSignalWindow): SignalWindow {
    const tail = raw.values.slice(-32768);
    let minimumSentinel = Infinity;
    for (let i = 0; i < raw.values.length; i += 8192) {
        minimumSentinel = Math.min(
            minimumSentinel,
            magnitude(raw.values.slice(i, i + 8192), REFERENCE_HZ, raw.sampleRate)
        );
    }
    return {
        firstFrame: raw.firstFrame,
        endFrame: raw.endFrame,
        sampleRate: raw.sampleRate,
        frames: raw.values.length,
        rms: Math.sqrt(tail.reduce((sum, v) => sum + v * v, 0) / tail.length),
        sentinel: magnitude(tail, REFERENCE_HZ, raw.sampleRate),
        preview: magnitude(tail, PREVIEW_HZ, raw.sampleRate),
        minimumSentinel,
    };
}
