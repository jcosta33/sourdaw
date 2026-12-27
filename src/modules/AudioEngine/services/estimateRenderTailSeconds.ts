/**
 * Longest declared render tail across a project, in seconds.
 *
 * This used to be a hardcoded switch over `builtin-reverb` and
 * `builtin-delay`, which gave every other tail-producing device a tail of zero:
 * the ProofChamber reverb, the Faust reverbs and delays, the convolution
 * reverb, and every instrument release stage were all truncated on export even
 * with auto-detect enabled. Devices now declare their own tail (see
 * `DeviceTailDeclaration` in Arrangement's models) and this service only
 * evaluates the declaration, so adding a device no longer means editing the
 * export path.
 *
 * The declaration types are mirrored structurally rather than imported: this is
 * a pure service and models are never re-exported across modules. A conformance
 * spec pins this mirror against the real descriptors so the two cannot drift.
 */

import { decayToRt60Seconds } from '#/utils/reverbDecayLaw';

/** Decay to -60 dB, the standard reverb-tail convention. */
const MINUS_60_DB = 0.001;

/**
 * Ceiling on an auto-detected tail. A declaration can produce an arbitrarily
 * long tail (a near-unity feedback loop trends to infinity), and export has to
 * terminate. Raised from the original 30 s, which clipped long reverbs.
 */
export const MAX_AUTO_TAIL_SECONDS = 60;

export type TailDeclarationLike =
    | { kind: 'fixed'; seconds: number; predelayMsParameterId?: string }
    | { kind: 'decaySeconds'; parameterId: string; defaultSeconds: number; predelayMsParameterId?: string }
    | {
          kind: 'mappedDecaySeconds';
          parameterId: string;
          defaultValue: number;
          law: 'dutch-oven-rt60';
          predelayMsParameterId?: string;
      }
    | {
          kind: 'feedbackLoop';
          feedbackParameterId: string;
          defaultFeedback: number;
          maxFeedback: number;
          loopParameterId: string;
          loopUnit: 'ms' | 's';
          defaultLoopSeconds: number;
      }
    | {
          kind: 'mappedFeedbackLoop';
          feedbackParameterId: string;
          defaultFeedbackControlValue: number;
          feedbackAtZero: number;
          feedbackPerUnit: number;
          maxFeedback: number;
          frequencyParameterId: string;
          defaultFrequency: number;
      }
    | {
          kind: 'stateFeedbackLoop';
          feedbackPath: readonly string[];
          defaultFeedback: number;
          minFeedback?: number;
          maxFeedback: number;
          loopPath?: readonly string[];
          loopUnit: 'ms' | 's';
          defaultLoopSeconds: number;
          minLoopSeconds?: number;
          maxLoopSeconds?: number;
          enabledPath?: readonly string[];
          defaultEnabledValue?: number;
          automatableEnabledParameterId?: string;
          stateGuard?: { path: readonly string[]; equals: string | number };
      }
    | { kind: 'parallel'; tails: readonly TailDeclarationLike[] }
    /**
     * A tail that never ends — a hosted plugin reporting its format's infinite
     * sentinel. It makes every route through it unbounded, so the estimate is
     * the ceiling and says it was clamped, rather than a figure that reads as
     * a measured decay.
     */
    | { kind: 'unbounded' };

type DeviceLike = {
    type: string;
    parameterValues: Record<string, number>;
    deviceState?: unknown;
    /** Enabled automation parameters actually projected for this device. */
    automatedParameterIds?: readonly string[];
    bypassed: boolean;
    /** Declared by the device's descriptor; absent means the device has no tail. */
    tail?: TailDeclarationLike;
};

type TrackLike = {
    devices: DeviceLike[];
    /**
     * Tail already baked into a pre-rendered buffer for this track, in seconds.
     * A frozen track plays a buffer whose decay was captured at freeze time; its
     * devices are bypassed at playback, so the buffer — not the device list —
     * is what still needs room at the end of the render.
     */
    bakedTailSeconds?: number;
    /**
     * This track's identity and routing edges, projected in by the caller so the
     * service can follow them without looking anything up.
     *
     * All three are optional, and a caller that supplies none gets the
     * single-chain answer — which is what freeze wants, since it evaluates one
     * track's devices and has no routing to give.
     */
    id?: string;
    outputId?: string;
    /** Optional PDC output route delay holding this track's direct output back (seconds). */
    outputDelaySeconds?: number;
    sends?: ReadonlyArray<{ busId: string; delaySeconds?: number }>;
};

function readParameter(device: DeviceLike, parameterId: string, fallback: number): number {
    const value = device.parameterValues[parameterId];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return value;
}

function readStateValue(deviceState: unknown, path: readonly string[]): unknown {
    let value = deviceState;
    for (const key of path) {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return undefined;
        }
        value = (value as Record<string, unknown>)[key];
    }
    return value;
}

function readStateNumber(deviceState: unknown, path: readonly string[], fallback: number): number {
    const value = readStateValue(deviceState, path);
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function feedbackTailSeconds({
    feedback,
    minFeedback = 0,
    maxFeedback,
    loopSeconds,
}: {
    feedback: number;
    minFeedback?: number;
    maxFeedback: number;
    loopSeconds: number;
}): number {
    const boundedFeedback = Math.min(maxFeedback, Math.max(minFeedback, feedback));
    if (boundedFeedback <= 0) {
        return 0;
    }

    const repeatsToSilence = Math.log(MINUS_60_DB) / Math.log(boundedFeedback);
    const tailSeconds = loopSeconds * repeatsToSilence;
    return Number.isFinite(tailSeconds) ? tailSeconds : 0;
}

function evaluateFeedbackLoop(
    device: DeviceLike,
    tail: Extract<TailDeclarationLike, { kind: 'feedbackLoop' }>
): number {
    const defaultLoop = tail.loopUnit === 'ms' ? tail.defaultLoopSeconds * 1000 : tail.defaultLoopSeconds;
    const declaredLoop = readParameter(device, tail.loopParameterId, defaultLoop);
    const loopSeconds = tail.loopUnit === 'ms' ? declaredLoop / 1000 : declaredLoop;
    return feedbackTailSeconds({
        feedback: readParameter(device, tail.feedbackParameterId, tail.defaultFeedback),
        maxFeedback: tail.maxFeedback,
        loopSeconds,
    });
}

function evaluateMappedFeedbackLoop(
    device: DeviceLike,
    tail: Extract<TailDeclarationLike, { kind: 'mappedFeedbackLoop' }>
): number {
    const frequency = readParameter(device, tail.frequencyParameterId, tail.defaultFrequency);
    if (frequency <= 0) {
        return 0;
    }
    const control = readParameter(device, tail.feedbackParameterId, tail.defaultFeedbackControlValue);
    return feedbackTailSeconds({
        feedback: tail.feedbackAtZero + tail.feedbackPerUnit * control,
        maxFeedback: tail.maxFeedback,
        loopSeconds: 1 / frequency,
    });
}

function evaluateStateFeedbackLoop(
    device: DeviceLike,
    tail: Extract<TailDeclarationLike, { kind: 'stateFeedbackLoop' }>
): number {
    let deviceState = device.deviceState;
    if (tail.stateGuard !== undefined && readStateValue(deviceState, tail.stateGuard.path) !== tail.stateGuard.equals) {
        deviceState = undefined;
    }

    if (tail.enabledPath !== undefined) {
        const enabled = readStateNumber(deviceState, tail.enabledPath, tail.defaultEnabledValue ?? 0);
        const automationCanEnable =
            tail.automatableEnabledParameterId !== undefined &&
            device.automatedParameterIds?.includes(tail.automatableEnabledParameterId) === true;
        if (enabled <= 0 && !automationCanEnable) {
            return 0;
        }
    }

    let loopSeconds = tail.defaultLoopSeconds;
    if (tail.loopPath !== undefined) {
        const defaultLoop = tail.loopUnit === 'ms' ? tail.defaultLoopSeconds * 1000 : tail.defaultLoopSeconds;
        const declaredLoop = readStateNumber(deviceState, tail.loopPath, defaultLoop);
        loopSeconds = tail.loopUnit === 'ms' ? declaredLoop / 1000 : declaredLoop;
    }
    loopSeconds = Math.max(tail.minLoopSeconds ?? 0, Math.min(tail.maxLoopSeconds ?? Infinity, loopSeconds));

    return feedbackTailSeconds({
        feedback: readStateNumber(deviceState, tail.feedbackPath, tail.defaultFeedback),
        minFeedback: tail.minFeedback,
        maxFeedback: tail.maxFeedback,
        loopSeconds,
    });
}

/** Pre-delay shifts the whole tail later, so it adds to the sounding length. */
function withPredelay(device: DeviceLike, seconds: number, predelayMsParameterId: string | undefined): number {
    if (predelayMsParameterId === undefined) {
        return seconds;
    }
    return seconds + readParameter(device, predelayMsParameterId, 0) / 1000;
}

function evaluateDeclaration(device: DeviceLike, tail: TailDeclarationLike): number {
    if (tail.kind === 'parallel') {
        let longest = 0;
        for (const child of tail.tails) {
            longest = Math.max(longest, evaluateDeclaration(device, child));
        }
        return longest;
    }

    if (tail.kind === 'unbounded') {
        return Number.POSITIVE_INFINITY;
    }

    if (tail.kind === 'stateFeedbackLoop') {
        return evaluateStateFeedbackLoop(device, tail);
    }

    if (tail.kind === 'mappedFeedbackLoop') {
        return evaluateMappedFeedbackLoop(device, tail);
    }

    if (tail.kind === 'fixed') {
        return withPredelay(device, tail.seconds, tail.predelayMsParameterId);
    }

    if (tail.kind === 'mappedDecaySeconds') {
        // The stored value is normalised; the law owns what it means in seconds.
        const normalised = readParameter(device, tail.parameterId, tail.defaultValue);
        return withPredelay(device, decayToRt60Seconds(normalised), tail.predelayMsParameterId);
    }

    if (tail.kind === 'decaySeconds') {
        const decaySeconds = readParameter(device, tail.parameterId, tail.defaultSeconds);
        return withPredelay(device, decaySeconds, tail.predelayMsParameterId);
    }

    return evaluateFeedbackLoop(device, tail);
}

/**
 * Composition rule: **sum along a track's chain, then take the longest track.**
 *
 * `buildDeviceChain` wires a track's devices in genuine series
 * (`prev.connect(dn.inputNode); prev = dn.outputNode`), so their tails cascade
 * rather than overlap. A delay ringing for 1.9 s feeds a reverb, and that reverb
 * then needs its own full decay to resolve the delay's *last* echo — so the
 * track needs 1.9 + 2 s, not the 2 s a flat maximum would reserve. Taking the
 * maximum truncated exactly that difference off the end of the export.
 *
 * Summing is an upper bound, and how loose a bound depends on what is chained:
 *
 *  - **Discrete into continuous** (delay into reverb) is close to exact. The
 *    delay's last audible echo arrives at the end of the delay's own tail, and
 *    the reverb then needs its full decay to resolve *that* echo, so the two
 *    genuinely run end to end.
 *  - **Continuous into continuous** (reverb into reverb) over-reserves, and not
 *    slightly. Two decaying impulse responses in series produce a decay
 *    dominated by the slower time constant, not by the sum of the two: a 6 s
 *    convolution reverb into a 6 s hall sums to 12 s where -60 dB actually
 *    arrives nearer 6-8 s, so an ordinary double-reverb chain buys several
 *    seconds of avoidable silence.
 *
 * The bias is kept because over-reserving costs trailing near-silence while
 * under-reserving is an audible cut, and the result is bounded by
 * `MAX_AUTO_TAIL_SECONDS`. The cheap improvement, if the waste matters, is to
 * mark declarations as discrete or continuous and combine consecutive
 * continuous ones with a maximum rather than a sum — that needs a field on the
 * declaration, not a model of convolution, and is deliberately not built here.
 *
 * Tracks are taken as a maximum, not a sum: they render in parallel, so the
 * export must last as long as the slowest one, not their total.
 *
 * **The same cascade runs across routing edges, and is summed too.** A track
 * feeding a bus plays into that bus's own chain, so a bus reverb needs its full
 * decay to resolve the last of the track's ringing — a delay at ~1.885 s into a
 * 2 s bus reverb genuinely needs ~3.885 s, where scoring the two as independent
 * chains reserved 2 and cut the difference off the end. Sends are edges exactly
 * as outputs are. Across a track's several destinations the answer is the
 * longest path, not the total, because those are alternative routes for one
 * signal; see `longestTotalFrom`.
 */
export type EstimateRenderTailSecondsOutput = {
    /** Tail to reserve, already bounded by `MAX_AUTO_TAIL_SECONDS`. */
    seconds: number;
    /**
     * The same total before the ceiling was applied. A caller that feeds this
     * estimate back into another estimate must carry this rather than `seconds`,
     * or a pre-clamped value re-enters as if it were the real total and the
     * outer clamp check silently passes.
     */
    uncappedSeconds: number;
    /**
     * True when the ceiling, not the project, decided the answer. Callers that
     * show the figure must say so: a clamped 60.00 reads identically to a
     * computed 60.00 otherwise.
     */
    clamped: boolean;
};

/** What one track's own chain adds, before anything downstream of it. */
function chainTailSeconds(track: TrackLike): number {
    let chainTail = Math.max(0, track.bakedTailSeconds ?? 0);
    for (const device of track.devices) {
        if (device.bypassed || !device.tail) {
            continue;
        }

        const tailSeconds = evaluateDeclaration(device, device.tail);
        if (tailSeconds === Number.POSITIVE_INFINITY) {
            return Number.POSITIVE_INFINITY;
        }
        if (Number.isFinite(tailSeconds) && tailSeconds > 0) {
            chainTail += tailSeconds;
        }
    }
    return chainTail;
}

function sanitizePositiveSeconds(seconds: number | undefined): number {
    if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
        return 0;
    }
    return seconds;
}

export function estimateRenderTailSeconds(tracks: ReadonlyArray<TrackLike>): EstimateRenderTailSecondsOutput {
    const trackById = new Map<string, TrackLike>();
    for (const track of tracks) {
        if (track.id !== undefined) {
            trackById.set(track.id, track);
        }
    }

    /**
     * Where this track's signal goes: its output, plus every send, each paired
     * with any PDC route delay on that edge.
     *
     * An id that names nothing in the set contributes no edge. `outputId` is
     * routinely `hw_out`, which is never a track, or `master` in a project that
     * carries no master track record — both are genuine ends of the line.
     */
    function destinationsOf(track: TrackLike): Array<{ track: TrackLike; edgeDelaySeconds: number }> {
        const destinations: Array<{ track: TrackLike; edgeDelaySeconds: number }> = [];
        if (track.outputId !== undefined) {
            const output = trackById.get(track.outputId);
            if (output) {
                destinations.push({
                    track: output,
                    edgeDelaySeconds: sanitizePositiveSeconds(track.outputDelaySeconds),
                });
            }
        }
        for (const send of track.sends ?? []) {
            const bus = trackById.get(send.busId);
            if (bus) {
                destinations.push({
                    track: bus,
                    edgeDelaySeconds: sanitizePositiveSeconds(send.delaySeconds),
                });
            }
        }
        return destinations;
    }

    /**
     * The longest total this track can produce: its own chain plus the longest
     * of the chains it feeds (including any route delay on each edge, or on a
     * terminal direct output that resolves outside `trackById`).
     *
     * A **maximum** over destinations, not a sum. A track feeds its output and
     * each of its sends simultaneously, so those are alternative routes for one
     * signal; adding them would reserve time no single path needs.
     *
     * The visited set is scoped to the current path and unwound on the way out,
     * so a node genuinely reachable by two routes is still scored on both. It
     * exists to terminate: routing cycles are rejected at the mutation boundary,
     * but a document written before that guard can still hold one, so the walk
     * must not trust the invariant. Graphs here are session-sized, and this is
     * the same shape `getTrackLatency` already walks for the same reason.
     */
    function longestTotalFrom(track: TrackLike, onPath: Set<TrackLike>): number {
        if (onPath.has(track)) {
            return 0;
        }

        onPath.add(track);
        let longestDownstream = 0;
        if (track.outputId === undefined || !trackById.has(track.outputId)) {
            longestDownstream = sanitizePositiveSeconds(track.outputDelaySeconds);
        }
        for (const destination of destinationsOf(track)) {
            const candidate = destination.edgeDelaySeconds + longestTotalFrom(destination.track, onPath);
            if (candidate > longestDownstream) {
                longestDownstream = candidate;
            }
        }
        onPath.delete(track);

        return chainTailSeconds(track) + longestDownstream;
    }

    let longestChain = 0;
    for (const track of tracks) {
        const total = longestTotalFrom(track, new Set());
        if (total > longestChain) {
            longestChain = total;
        }
    }

    const uncapped = Math.max(0, longestChain);
    return {
        seconds: Math.min(MAX_AUTO_TAIL_SECONDS, uncapped),
        uncappedSeconds: uncapped,
        clamped: uncapped > MAX_AUTO_TAIL_SECONDS,
    };
}
