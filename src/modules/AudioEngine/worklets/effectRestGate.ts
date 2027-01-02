/**
 * Isolated silence-resting primitives, holdover gates, and per-effect decay
 * trackers for browser AudioWorklet effect processors.
 *
 * ZERO external imports and ZERO audio-thread allocations: every helper and
 * tracker operates on preallocated scalars and typed arrays.
 */

/** -240 dBFS floor matching the native audio engine's quiet-tail threshold. */
export const OUTPUT_QUIET_THRESHOLD = 1e-12;

/** Sentinel holdover indicating the effect must remain active across silence. */
export const ALWAYS_ACTIVE_HOLDOVER = -1;

const CRUST_ALGORITHM_RELEASE_MS = [320, 60, 150, 120, 30, 260, 450, 12] as const;
const GLUTEN_DIODE_RECOVERY_MS = [50, 100, 400, 800, 1500] as const;

/**
 * Return the first frame index in `0..frames` with any non-zero sample in
 * either channel, or `-1` when all frames are `0` (or `-0`).
 *
 * Non-finite samples (`NaN`, `±Infinity`) satisfy `sample !== 0` and wake
 * immediately so sanitization paths continue to run.
 */
export function firstNonZeroFrame(
    left: Float32Array | undefined,
    right: Float32Array | undefined,
    frames: number
): number {
    if (!left) {
        return right ? firstNonZeroInChannel(right, 0, Math.min(frames, right.length)) : -1;
    }
    if (!right) {
        return firstNonZeroInChannel(left, 0, Math.min(frames, left.length));
    }
    const limit = Math.min(frames, left.length, right.length);
    for (let frame = 0; frame < limit; frame++) {
        if ((left[frame] ?? 0) !== 0 || (right[frame] ?? 0) !== 0) {
            return frame;
        }
    }
    return firstNonZeroTail(left, right, limit, frames);
}

function firstNonZeroTail(left: Float32Array, right: Float32Array, start: number, frames: number): number {
    const leftLimit = Math.min(frames, left.length);
    if (leftLimit > start) {
        return firstNonZeroInChannel(left, start, leftLimit);
    }
    const rightLimit = Math.min(frames, right.length);
    if (rightLimit > start) {
        return firstNonZeroInChannel(right, start, rightLimit);
    }
    return -1;
}

function firstNonZeroInChannel(channel: Float32Array, start: number, end: number): number {
    for (let frame = start; frame < end; frame++) {
        if ((channel[frame] ?? 0) !== 0) {
            return frame;
        }
    }
    return -1;
}

/** True when every frame in `0..frames` is `0` (or `-0`) on both channels. */
export function isBlockSilent(
    left: Float32Array | undefined,
    right: Float32Array | undefined,
    frames: number
): boolean {
    return firstNonZeroFrame(left, right, frames) === -1;
}

/**
 * Return the first frame index in `0..frames` with any non-zero sample across
 * `channels[0..channelCount - 1]`, or `-1` when every active channel is silent.
 */
export function firstNonZeroChannelFrame(
    channels: readonly (Float32Array | undefined)[],
    channelCount: number,
    frames: number
): number {
    const count = Math.min(channels.length, channelCount);
    let earliest = -1;
    for (let ch = 0; ch < count; ch++) {
        const data = channels[ch];
        if (!data) {
            continue;
        }
        const limit = Math.min(frames, data.length);
        const cap = earliest === -1 ? limit : Math.min(limit, earliest);
        const found = firstNonZeroInChannel(data, 0, cap);
        if (found === 0) {
            return 0;
        }
        if (found > 0) {
            earliest = found;
        }
    }
    return earliest;
}

function isChannelQuiet(channel: Float32Array | undefined, frames: number): boolean {
    if (!channel) {
        return true;
    }
    const limit = Math.min(frames, channel.length);
    for (let frame = 0; frame < limit; frame++) {
        if (!(Math.abs(channel[frame] ?? 0) <= OUTPUT_QUIET_THRESHOLD)) {
            return false;
        }
    }
    return true;
}

/**
 * True when every frame in `0..frames` on both channels satisfies
 * `Math.abs(sample) <= OUTPUT_QUIET_THRESHOLD`. Non-finite samples return `false`.
 */
export function isOutputQuiet(
    left: Float32Array | undefined,
    right: Float32Array | undefined,
    frames: number
): boolean {
    return isChannelQuiet(left, frames) && isChannelQuiet(right, frames);
}

/** Fill every defined channel in `output` with `0`. */
export function fillSilentChannels(output: Float32Array[] | undefined): void {
    if (!output) {
        return;
    }
    for (let ch = 0; ch < output.length; ch++) {
        output[ch]?.fill(0);
    }
}

/**
 * Per-processor holdover gate matching the native engine's `EffectRestGate`.
 *
 * Starts awake (`isResting === false`) so newly loaded effects with
 * self-generating floors (such as dither or noise) must prove quiet output
 * across their full holdover window before resting.
 */
export class EffectRestGate {
    private _resting = false;
    private _quietFrames = 0;
    private _restedBlocks = 0;

    get isResting(): boolean {
        return this._resting;
    }

    get restedBlocks(): number {
        return this._restedBlocks;
    }

    /** Wake immediately, requiring a fresh holdover window before resting again. */
    wake(): void {
        this._resting = false;
        this._quietFrames = 0;
    }

    /**
     * Decide whether the current render quantum can skip DSP processing.
     * Pass `ALWAYS_ACTIVE_HOLDOVER` (or `< 0`) when the effect must stay active.
     */
    shouldSkip(holdoverFrames: number, inputSilent: boolean): boolean {
        if (holdoverFrames < 0) {
            this.wake();
            return false;
        }
        if (this._resting && inputSilent) {
            this._restedBlocks += 1;
            return true;
        }
        if (!inputSilent) {
            this.wake();
        }
        return false;
    }

    /** Check `shouldSkip`, and when skipping, zero every output channel. */
    skipIfSilent(holdoverFrames: number, inputSilent: boolean, output: Float32Array[] | undefined): boolean {
        if (this.shouldSkip(holdoverFrames, inputSilent)) {
            fillSilentChannels(output);
            return true;
        }
        return false;
    }

    /**
     * Record a processed block and transition into rest once `holdoverFrames`
     * consecutive silent-input + quiet-output frames have been observed.
     * Returns `true` only on the transition from awake to resting.
     */
    recordProcessed(holdoverFrames: number, blockQuiet: boolean, frames: number): boolean {
        if (holdoverFrames < 0 || !blockQuiet) {
            this.wake();
            return false;
        }
        const wasResting = this._resting;
        this._quietFrames += frames;
        if (this._quietFrames >= holdoverFrames) {
            this._resting = true;
            return !wasResting;
        }
        return false;
    }
}

/** Holdover tracker mirroring `CrustBody::quiet_holdover_frames`. */
export class CrustRestTracker {
    private _algorithmReleaseMs = 320;
    private _releaseMs = 0;
    private _releaseAuto = true;
    private _lookaheadMs = 2;

    updateParam(name: string, value: number): void {
        if (!Number.isFinite(value)) {
            return;
        }
        switch (name) {
            case 'style': {
                const index = Math.trunc(Math.max(0, value));
                if (index === 1) {
                    this._algorithmReleaseMs = 60;
                } else if (index === 2) {
                    this._algorithmReleaseMs = 12;
                } else {
                    this._algorithmReleaseMs = 320;
                }
                break;
            }
            case 'algorithm': {
                const index = Math.trunc(Math.max(0, value));
                this._algorithmReleaseMs = CRUST_ALGORITHM_RELEASE_MS[index] ?? 320;
                break;
            }
            case 'release':
                this._releaseMs = Math.min(1000, Math.max(0, value));
                break;
            case 'releaseAuto':
            case 'release_auto':
                this._releaseAuto = value > 0.5;
                break;
            case 'lookahead':
                this._lookaheadMs = Math.min(10, Math.max(0, value));
                break;
        }
    }

    holdoverFrames(sampleRate: number): number {
        const releaseAuto = this._releaseAuto || this._releaseMs <= 0;
        const effectiveReleaseMs = releaseAuto ? this._algorithmReleaseMs : this._releaseMs;
        const lookaheadSecs = this._lookaheadMs * 0.001;
        const holdoverSecs = effectiveReleaseMs * 0.001 * 18.0 + lookaheadSecs + 0.15;
        return Math.ceil(holdoverSecs * Math.max(1, sampleRate));
    }
}

function clampTopology(value: number, fallback: number): number {
    const topo = Math.trunc(Math.max(0, value));
    return topo >= 0 && topo <= 3 ? topo : fallback;
}

/** Holdover tracker mirroring `GlutenBody::quiet_holdover_frames`. */
export class GlutenRestTracker {
    private _vcaReleaseMs = 300;
    private _fetReleaseMs = 300;
    private _diodeReleaseMs = 400;
    private _autoRelease = true;
    private _topology = 0;
    private _blendTopology = 1;
    private _blendAmount = 0;

    updateParam(name: string, value: number): void {
        if (!Number.isFinite(value)) {
            return;
        }
        if (name === 'release') {
            const clamped = Math.min(5000, Math.max(25, value));
            this._vcaReleaseMs = clamped;
            this._fetReleaseMs = clamped;
            return;
        }
        if (name === 'autoRelease' || name === 'auto_release') {
            this._autoRelease = value > 0.5;
            return;
        }
        if (name === 'recovery') {
            const index = Math.min(4, Math.max(0, Math.trunc(Math.max(0, value)) - 1));
            this._diodeReleaseMs = GLUTEN_DIODE_RECOVERY_MS[index] ?? 1500;
            return;
        }
        this._updateRoutingParam(name, value);
    }

    private _updateRoutingParam(name: string, value: number): void {
        if (name === 'topology') {
            this._topology = clampTopology(value, 0);
            return;
        }
        if (name === 'blendTopology' || name === 'blend_topology') {
            this._blendTopology = clampTopology(value, 1);
            return;
        }
        if (name === 'blendAmount' || name === 'blend_amount') {
            this._blendAmount = Math.min(1, Math.max(0, value));
            return;
        }
        if (name === 'style') {
            this._applyStyle(Math.trunc(Math.max(0, value)));
        }
    }

    private _applyStyle(style: number): void {
        if (style === 1) {
            this._topology = 2;
            this._fetReleaseMs = 250;
            return;
        }
        if (style === 2) {
            this._topology = 1;
            return;
        }
        if (style === 3) {
            this._topology = 0;
            this._vcaReleaseMs = 800;
            this._autoRelease = false;
            return;
        }
        this._topology = 0;
        this._autoRelease = true;
    }

    private _topologyReleaseMs(topology: number): number {
        if (topology === 1) {
            return 0;
        }
        if (topology === 2) {
            return this._fetReleaseMs;
        }
        if (topology === 3) {
            return this._diodeReleaseMs;
        }
        return this._autoRelease ? Math.max(this._vcaReleaseMs, 619) : this._vcaReleaseMs;
    }

    holdoverFrames(sampleRate: number): number {
        let activeReleaseMs = this._topologyReleaseMs(this._topology);
        let optoActive = this._topology === 1;
        if (this._blendAmount > 0.001) {
            activeReleaseMs = Math.max(activeReleaseMs, this._topologyReleaseMs(this._blendTopology));
            optoActive = optoActive || this._blendTopology === 1;
        }
        let seconds = Math.max(1.0, activeReleaseMs * 0.001 * 24.0 + 0.25);
        if (optoActive) {
            seconds = Math.max(seconds, 48.5);
        }
        return Math.ceil(Math.max(1, sampleRate) * seconds);
    }
}

/** Holdover tracker mirroring `ProofBody::quiet_holdover_frames`. */
export class ProofRestTracker {
    private readonly _releaseMs = new Float32Array(9).fill(100);

    updateParam(name: string, value: number): void {
        if (!Number.isFinite(value)) {
            return;
        }
        if (name === 'lim_release') {
            this._releaseMs[0] = Math.min(500, Math.max(10, value));
            return;
        }
        const slot = proofReleaseSlot(name);
        if (slot >= 0) {
            this._releaseMs[slot] = Math.min(2000, Math.max(10, value));
        }
    }

    holdoverFrames(sampleRate: number, latencySamples = 0): number {
        let maxReleaseMs = 0;
        for (let index = 0; index < this._releaseMs.length; index++) {
            const release = this._releaseMs[index] ?? 0;
            if (release > maxReleaseMs) {
                maxReleaseMs = release;
            }
        }
        const holdoverSecs = maxReleaseMs * 0.001 * 18.0 + 0.25;
        return Math.max(0, latencySamples) + Math.ceil(Math.max(1, sampleRate) * holdoverSecs);
    }
}

function proofReleaseSlot(name: string): number {
    switch (name) {
        case 'dyn_band0_release':
            return 1;
        case 'dyn_band1_release':
            return 2;
        case 'dyn_band2_release':
            return 3;
        case 'dyn_band3_release':
            return 4;
        case 'dyneq_band0_release':
            return 5;
        case 'dyneq_band1_release':
            return 6;
        case 'dyneq_band2_release':
            return 7;
        case 'dyneq_band3_release':
            return 8;
        default:
            return -1;
    }
}

/** Holdover tracker mirroring `GrinderBody::rest_policy`. */
export class GrinderRestTracker {
    private _gateEnabled = false;
    private _gateReleaseMs = 90;
    private _preCompEnabled = false;
    private _preCompReleaseMs = 200;
    private _postCompEnabled = false;
    private _postCompReleaseMs = 200;
    private _sagRecoveryMs = 200;

    updateParam(name: string, value: number): void {
        if (!Number.isFinite(value)) {
            return;
        }
        switch (name) {
            case 'gateEnabled':
                this._gateEnabled = value > 0.5;
                break;
            case 'gateRelease':
                this._gateReleaseMs = Math.max(5, value);
                break;
            case 'preCompressorEnabled':
                this._preCompEnabled = value > 0.5;
                break;
            case 'preCompressorRelease':
                this._preCompReleaseMs = Math.max(1, value);
                break;
            case 'postCompressorEnabled':
                this._postCompEnabled = value > 0.5;
                break;
            case 'postCompressorRelease':
                this._postCompReleaseMs = Math.max(1, value);
                break;
            case 'sagRecovery':
                this._sagRecoveryMs = Math.max(1, value);
                break;
        }
    }

    restoreParam(name: string): void {
        switch (name) {
            case 'gateEnabled':
                this._gateEnabled = false;
                break;
            case 'gateRelease':
                this._gateReleaseMs = 90;
                break;
            case 'preCompressorEnabled':
                this._preCompEnabled = false;
                break;
            case 'preCompressorRelease':
                this._preCompReleaseMs = 200;
                break;
            case 'postCompressorEnabled':
                this._postCompEnabled = false;
                break;
            case 'postCompressorRelease':
                this._postCompReleaseMs = 200;
                break;
            case 'sagRecovery':
                this._sagRecoveryMs = 200;
                break;
        }
    }

    holdoverFrames(sampleRate: number): number {
        let maxTauMs = this._sagRecoveryMs * 2.1;
        if (this._gateEnabled) {
            maxTauMs = Math.max(maxTauMs, Math.max(5, this._gateReleaseMs));
        }
        if (this._preCompEnabled) {
            maxTauMs = Math.max(maxTauMs, this._preCompReleaseMs);
        }
        if (this._postCompEnabled) {
            maxTauMs = Math.max(maxTauMs, this._postCompReleaseMs);
        }
        if (maxTauMs > 5000) {
            return ALWAYS_ACTIVE_HOLDOVER;
        }
        const secs = Math.max(1.0, maxTauMs * 0.001 * 18.0 + 0.1);
        return Math.ceil(Math.max(1, sampleRate) * secs);
    }
}

const KNEAD_RETUNE_SETTLE_SEMITONES = 0.001;

/** Retune glide tracker mirroring `KneadEngine::advance_retune_glide`. */
export class KneadGlideTracker {
    private _appliedShift = 0;
    private _glideSampleAcc = 0;
    private readonly _sampleRate: number;

    constructor(sampleRate = 48_000) {
        this._sampleRate = Math.max(1, sampleRate);
    }

    get appliedShift(): number {
        return this._appliedShift;
    }

    isUnwinding(targetShift: number): boolean {
        return targetShift !== 0 || this._appliedShift !== 0;
    }

    advance(frames: number, frameSize: number, targetShift: number, retuneSpeedMs: number): void {
        const safeFrameSize = Math.max(1, frameSize);
        this._glideSampleAcc += frames;
        while (this._glideSampleAcc >= safeFrameSize) {
            this._glideSampleAcc -= safeFrameSize;
            this._stepFrame(safeFrameSize, targetShift, retuneSpeedMs);
        }
    }

    private _stepFrame(frameSize: number, targetShift: number, retuneSpeedMs: number): void {
        if (targetShift === 0 && this._appliedShift === 0) {
            return;
        }
        if (retuneSpeedMs <= 0) {
            this._appliedShift = targetShift;
            return;
        }
        const frameMs = (frameSize * 1000) / this._sampleRate;
        const alpha = 1 - Math.exp(-frameMs / retuneSpeedMs);
        this._appliedShift += (targetShift - this._appliedShift) * alpha;
        if (Math.abs(targetShift - this._appliedShift) < KNEAD_RETUNE_SETTLE_SEMITONES) {
            this._appliedShift = targetShift;
        }
    }
}
