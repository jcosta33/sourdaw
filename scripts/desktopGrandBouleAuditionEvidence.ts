const PREVIEW_HZ = 261.625565;
const RELEASE_RATIO_LIMIT = 0.35;

type RawSignalWindow = {
    firstFrame: number;
    endFrame: number;
    sampleRate: number;
    values: number[];
};

type EarlyPreview = {
    firstFrame: number;
    endFrame: number;
    frames: number;
    preview: number;
};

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
    early: EarlyPreview | null;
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
    restartClock?:
        'advancing' | 'playing-motion-unobserved' | 'transport-stopped' | 'engine-not-rendering' | 'unavailable';
};
export type AuditionObservations = {
    input: string | null;
    output: string | null;
    trackId: string | null;
    referenceTrackId: string | null;
    deviceId: string | null;
    quiet: SignalWindow | null;
    trials: AuditionTrial[];
    operationFailure: AuditionOperationFailure | null;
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
        (w.frames === 32768 || w.frames === 98304) &&
        Number.isFinite(w.sampleRate) &&
        w.sampleRate >= 32000 &&
        w.sampleRate <= 192000 &&
        [w.rms, w.sentinel, w.preview, w.minimumSentinel].every((v) => Number.isFinite(v) && v >= 0 && v <= 2)
    );
}
/**
 * PCM covers packaged output on the capture clock, with 8192-frame sentinel checks.
 * The global native carrier does not attribute an individual voice or the product callback edge.
 * Each arm starts 4096 capture frames after pointer-down, then observes the same positive
 * and post-action frame ages. Measure early C4 from 100 to 200 ms after the trusted action,
 * and late C4 in the final 32768 frames of the post-action capture.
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
    }
    return previewReleaseFailure(observations.trials, floor);
}

function previewReleaseFailure(trials: AuditionTrial[], floor: number) {
    const [control, ...actions] = trials;
    if (!control || !earlyWindowValid(control)) {
        return 'clock-or-playback-invalid';
    }
    const heldLateRatio = control.late.preview / control.positive.preview;
    // Undamped C4 retained 6.9–7.6% across this fixed-age window in real captures and DSP replay.
    if (control.late.preview < floor || heldLateRatio < 0.05 || control.early.preview < floor) {
        return 'held-control-decayed';
    }
    const heldEarlyRatio = control.early.preview / control.positive.preview;
    for (const trial of actions) {
        if (!earlyWindowValid(trial)) {
            return 'clock-or-playback-invalid';
        }
        if (
            trial.early.preview > trial.positive.preview * heldEarlyRatio * RELEASE_RATIO_LIMIT ||
            trial.late.preview > trial.positive.preview * heldLateRatio * RELEASE_RATIO_LIMIT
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

function earlyWindowValid(trial: AuditionTrial): trial is AuditionTrial & { early: EarlyPreview } {
    const { late, early, actionFrame } = trial;
    if (!early) {
        return false;
    }
    const { firstFrame, endFrame } = earlyFrameRange(actionFrame, late.sampleRate);
    return (
        early.firstFrame === firstFrame &&
        early.endFrame === endFrame &&
        early.frames === endFrame - firstFrame &&
        firstFrame >= late.firstFrame &&
        endFrame <= late.endFrame &&
        Number.isFinite(early.preview) &&
        early.preview >= 0 &&
        early.preview <= 2
    );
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
        late.frames === 98304 &&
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

export function measureEarlyPreview(raw: RawSignalWindow, actionFrame: number): EarlyPreview | null {
    const { firstFrame, endFrame } = earlyFrameRange(actionFrame, raw.sampleRate);
    if (
        !Number.isSafeInteger(firstFrame) ||
        !Number.isSafeInteger(endFrame) ||
        firstFrame < raw.firstFrame ||
        endFrame > raw.endFrame ||
        endFrame - firstFrame < 3
    ) {
        return null;
    }
    const values = raw.values.slice(firstFrame - raw.firstFrame, endFrame - raw.firstFrame);
    if (values.length !== endFrame - firstFrame) {
        return null;
    }
    return { firstFrame, endFrame, frames: values.length, preview: magnitude(values, PREVIEW_HZ, raw.sampleRate) };
}

export function measureSignalWindow(raw: RawSignalWindow): SignalWindow {
    const tail = raw.values.slice(-32768);
    let minimumSentinel = Infinity;
    for (let i = 0; i < raw.values.length; i += 8192) {
        minimumSentinel = Math.min(minimumSentinel, magnitude(raw.values.slice(i, i + 8192), 220, raw.sampleRate));
    }
    return {
        firstFrame: raw.firstFrame,
        endFrame: raw.endFrame,
        sampleRate: raw.sampleRate,
        frames: raw.values.length,
        rms: Math.sqrt(tail.reduce((sum, v) => sum + v * v, 0) / tail.length),
        sentinel: magnitude(tail, 220, raw.sampleRate),
        preview: magnitude(tail, PREVIEW_HZ, raw.sampleRate),
        minimumSentinel,
    };
}
