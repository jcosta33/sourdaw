import { amplitudeToDb, MAX_LISTED_EVENTS, type Channels } from './dsp';

/**
 * Click detection works on the second difference d[n] = x[n] - 2x[n-1] + x[n-2],
 * which cancels smooth low-frequency content and leaves impulses and steps.
 *
 * Musical transients (drum onsets) also produce detections. That is accepted
 * for v1: the scenario decides where clicks are forbidden.
 */

type Detection = {
    /** Below this error a detection is inaudible whatever the context. */
    floor: number;
    /** The error must stand this many times above the local error RMS. */
    ratio: number;
    /** Context window for the local RMS, centred on the candidate. */
    contextSeconds: number;
};

/**
 * Gain steps the click detector misses, measured on a 97 Hz sine of amplitude 0.5 under a 250 ms
 * ramp from 0 to 1 at 48 kHz: holds of 48 samples or fewer, of 55 to 59, and of 495 (one carrier
 * period) are missed at one phase or more; 128, 480 and 960 are heard at all 8 phases. The numbers
 * belong to that signal: a slower ramp shrinks each step and hides more.
 * `scripts/__tests__/listenAutomationChecks.spec.ts`, 'zipper noise against the click detector'.
 */
const CLICK_DETECTION: Detection = { floor: 1e-3, ratio: 8, contextSeconds: 0.01 };
/** A jump must be at least about -34 dBFS and 12 times the local quadratic-prediction error. */
const DISCONTINUITY_DETECTION: Detection = { floor: 0.02, ratio: 12, contextSeconds: 0.02 };
/** The candidate's own neighbourhood is excluded so a click cannot hide itself. */
const EXCLUDE_SECONDS = 0.0005;
/** Detections closer than this belong to one audible event. */
const MERGE_SECONDS = 0.005;

export type ClickEvent = { timeSeconds: number; channel: number; magnitudeDb: number; ratioDb: number };
export type DiscontinuityEvent = {
    timeSeconds: number;
    channel: number;
    /** Prediction error at the first sample of the jump: how far it lies from the local trend. */
    step: number;
    magnitudeDb: number;
    ratioDb: number;
};
export type ClickMetrics = { count: number; events: ClickEvent[] };
export type DiscontinuityMetrics = { count: number; events: DiscontinuityEvent[] };

type Candidate = { index: number; magnitude: number; rms: number };

function secondDifference(channel: Float32Array, length: number): Float64Array {
    const diff = new Float64Array(length);
    for (let index = 2; index < length; index++) {
        diff[index] = channel[index]! - 2 * channel[index - 1]! + channel[index - 2]!;
    }
    return diff;
}

function findCandidates(diff: Float64Array, sampleRate: number, detection: Detection): Candidate[] {
    const prefix = new Float64Array(diff.length + 1);
    for (let index = 0; index < diff.length; index++) {
        prefix[index + 1] = prefix[index]! + diff[index]! * diff[index]!;
    }
    const half = Math.round((detection.contextSeconds / 2) * sampleRate);
    const exclude = Math.round(EXCLUDE_SECONDS * sampleRate);
    const sumRange = (from: number, to: number) => prefix[Math.min(diff.length, to)]! - prefix[Math.max(0, from)]!;
    const candidates: Candidate[] = [];
    for (let index = 2; index < diff.length; index++) {
        const magnitude = Math.abs(diff[index]!);
        if (magnitude < detection.floor) {
            continue;
        }
        const outerFrom = Math.max(0, index - half);
        const outerTo = Math.min(diff.length, index + half + 1);
        const innerFrom = Math.max(0, index - exclude);
        const innerTo = Math.min(diff.length, index + exclude + 1);
        const contextCount = outerTo - outerFrom - (innerTo - innerFrom);
        const contextSum = sumRange(outerFrom, outerTo) - sumRange(innerFrom, innerTo);
        const rms = contextCount > 0 ? Math.sqrt(Math.max(0, contextSum) / contextCount) : 0;
        if (magnitude > detection.ratio * rms) {
            candidates.push({ index, magnitude, rms });
        }
    }
    return candidates;
}

/** Candidates closer than the merge gap, in order; each group is one audible event. */
function groupCandidates(candidates: Candidate[], sampleRate: number): Candidate[][] {
    const gap = MERGE_SECONDS * sampleRate;
    const groups: Candidate[][] = [];
    let previousIndex = Number.NEGATIVE_INFINITY;
    for (const candidate of candidates) {
        const last = groups[groups.length - 1];
        if (last !== undefined && candidate.index - previousIndex <= gap) {
            last.push(candidate);
        } else {
            groups.push([candidate]);
        }
        previousIndex = candidate.index;
    }
    return groups;
}

/** The strongest candidate of each group. */
function mergeCandidates(candidates: Candidate[], sampleRate: number): Candidate[] {
    return groupCandidates(candidates, sampleRate).map((group) =>
        group.reduce((best, entry) => (entry.magnitude > best.magnitude ? entry : best))
    );
}

export function measureClicks(channels: Channels, length: number, sampleRate: number): ClickMetrics {
    const events: ClickEvent[] = [];
    let count = 0;
    for (const [channelIndex, channel] of channels.entries()) {
        const diff = secondDifference(channel, length);
        for (const click of mergeCandidates(findCandidates(diff, sampleRate, CLICK_DETECTION), sampleRate)) {
            count++;
            events.push({
                // d[n] is centred on sample n-1.
                timeSeconds: (click.index - 1) / sampleRate,
                channel: channelIndex,
                magnitudeDb: amplitudeToDb(click.magnitude),
                ratioDb: amplitudeToDb(click.magnitude / Math.max(click.rms, 1e-12)),
            });
        }
    }
    events.sort((a, b) => a.timeSeconds - b.timeSeconds);
    return { count, events: events.slice(0, MAX_LISTED_EVENTS) };
}

/**
 * Prediction error of a quadratic extrapolation of the three previous samples,
 * e[n] = x[n] - (3x[n-1] - 3x[n-2] + x[n-3]). Smooth material, which a local parabola
 * follows, leaves almost nothing; a value jump (splice, dropped samples, polarity flip,
 * step) leaves an error as large as the jump, then -2x and +1x of it on the next samples.
 */
function predictionError(channel: Float32Array, length: number): Float64Array {
    const error = new Float64Array(length);
    for (let index = 3; index < length; index++) {
        error[index] = channel[index]! - 3 * channel[index - 1]! + 3 * channel[index - 2]! - channel[index - 3]!;
    }
    return error;
}

/**
 * Value jumps, found inside sounding material as well as in near-silence. A sample is a
 * jump when its prediction error exceeds an absolute floor and stands out from the local
 * prediction-error RMS, measured around it without its own neighbourhood. The reported
 * time is the first sample of the jump and `step` is the prediction error there.
 *
 * Musical transients that change level faster than a parabola can follow (hard drum
 * attacks, a note starting from silence) are also reported; a scenario decides where
 * that is a defect.
 */
export function measureDiscontinuities(channels: Channels, length: number, sampleRate: number): DiscontinuityMetrics {
    const events: DiscontinuityEvent[] = [];
    let count = 0;
    for (const [channelIndex, channel] of channels.entries()) {
        const error = predictionError(channel, length);
        const candidates = findCandidates(error, sampleRate, DISCONTINUITY_DETECTION);
        for (const group of groupCandidates(candidates, sampleRate)) {
            count++;
            const first = group[0]!;
            const strongest = group.reduce((best, entry) => (entry.magnitude > best.magnitude ? entry : best));
            events.push({
                timeSeconds: first.index / sampleRate,
                channel: channelIndex,
                step: error[first.index]!,
                magnitudeDb: amplitudeToDb(strongest.magnitude),
                ratioDb: amplitudeToDb(strongest.magnitude / Math.max(strongest.rms, 1e-12)),
            });
        }
    }
    events.sort((a, b) => a.timeSeconds - b.timeSeconds);
    return { count, events: events.slice(0, MAX_LISTED_EVENTS) };
}
